// What: Checks bounded recorder slot decoding and loss reporting (read only mapping uses relaxed acquire fence, channel rejects invalid capacity, batch size handles zero and maximum).
// Why: Verifies the Rust CLI/runtime contract for bounded recorder slot decoding and loss reporting against real files, processes, and error boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

use crate::recorder_transport;

use std::os::unix::fs::FileExt;

use recorder_transport::{Channel, HEADER_BYTES, MAX_SLOTS, SLOT_BYTES};

const TOKEN: [u8; 16] = [42; 16];

#[test]
fn read_only_mapping_uses_relaxed_acquire_fence() {
    let source = include_str!("../../../src/recorder_transport.rs");
    let atomic = source
        .split("fn atomic_word(")
        .nth(1)
        .expect("shared atomic reader")
        .split("pub(crate) fn file(")
        .next()
        .expect("shared atomic reader body");
    assert!(atomic.contains("load(Ordering::Relaxed)"));
    assert!(atomic.contains("fence(Ordering::Acquire)"));
    assert!(!atomic.contains("load(Ordering::Acquire)"));
}

fn channel() -> Channel {
    Channel::new(TOKEN, 4).expect("create shared channel")
}

fn field(channel: &Channel, offset: u64, value: u32) {
    channel
        .file()
        .write_all_at(&value.to_le_bytes(), offset)
        .expect("write channel field");
}

fn slot(channel: &Channel, index: u32, state: u32, data: &[u8]) {
    let offset = HEADER_BYTES + u64::from(index) * SLOT_BYTES;
    field(channel, offset, state);
    field(
        channel,
        offset + 4,
        u32::try_from(data.len()).expect("convert value"),
    );
    channel
        .file()
        .write_all_at(data, offset + 8)
        .expect("write slot bytes");
}

#[test]
fn channel_rejects_invalid_capacity() {
    assert!(Channel::new(TOKEN, 0).is_err());
    assert!(Channel::new(TOKEN, MAX_SLOTS + 1).is_err());
}

#[test]
fn complete_slots_preserve_order() {
    let mut channel = channel();
    field(&channel, 40, 1);
    field(&channel, 32, 2);
    slot(&channel, 0, 1, b"first\n");
    slot(&channel, 1, 1, b"second\n");

    let first = channel.take(1, false).expect("read first slot");
    assert_eq!(first.bytes, b"first\n");
    assert!(first.pending);
    assert!(!first.integrity.is_incomplete());
    let last = channel.take(4, true).expect("read remaining slot");
    assert_eq!(last.bytes, b"second\n");
    assert!(!last.pending);
    assert!(!last.integrity.is_incomplete());
}

#[test]
fn partial_slot_blocks_later_records() {
    let mut channel = channel();
    field(&channel, 40, 1);
    field(&channel, 32, 2);
    slot(&channel, 0, 0, b"first\n");
    slot(&channel, 1, 1, b"second\n");

    let live = channel.take(4, false).expect("read live slots");
    assert_eq!(live.bytes, b"");
    assert!(live.pending);
    assert!(!live.integrity.is_incomplete());
    let stopped = channel.take(4, true).expect("read stopped slots");
    assert_eq!(stopped.bytes, b"");
    assert_eq!(stopped.salvage, [b"second\n".to_vec()]);
    assert!(stopped.integrity.is_incomplete());
}

#[test]
fn later_commit_unblocks_prefix() {
    let mut channel = channel();
    field(&channel, 40, 1);
    field(&channel, 32, 2);
    slot(&channel, 1, 1, b"second\n");
    assert_eq!(channel.take(4, false).expect("present handle").bytes, b"");

    slot(&channel, 0, 1, b"first\n");
    let batch = channel.take(4, true).expect("present handle");
    assert_eq!(batch.bytes, b"first\nsecond\n");
    assert!(!batch.integrity.is_incomplete());
}

#[test]
fn snapshot_is_bounded() {
    let channel = channel();
    field(&channel, 40, 1);
    field(&channel, 32, 2);
    slot(&channel, 0, 1, b"first\n");
    slot(&channel, 1, 1, b"second\n");
    let (bytes, incomplete) = channel.snapshot(6, true).expect("read bounded snapshot");
    assert_eq!(bytes, b"first\n");
    assert!(incomplete);
}

#[test]
fn snapshot_marks_uncommitted_reserved_slot_incomplete() {
    // Producer paused between reservation and commit at slot 1
    let mut ch = channel();
    field(&ch, 40, 1);
    field(&ch, 32, 2);
    slot(&ch, 0, 1, b"first\n");
    slot(&ch, 1, 0, b"uncommitted\n");

    let (live_bytes, live_incomplete) = ch.snapshot(1024, false).expect("live snapshot");
    assert_eq!(live_bytes, b"first\n");
    assert!(live_incomplete);

    ch.stop();
    let (stopped_bytes, stopped_incomplete) = ch.snapshot(1024, true).expect("stopped snapshot");
    assert_eq!(stopped_bytes, b"first\n");
    assert!(stopped_incomplete);

    // Producer paused at slot 0 while slot 1 is already committed: reader never jumps over slot 0
    let mut gapped = channel();
    field(&gapped, 40, 1);
    field(&gapped, 32, 2);
    slot(&gapped, 0, 0, b"uncommitted\n");
    slot(&gapped, 1, 1, b"second\n");

    let (g_live, g_live_inc) = gapped.snapshot(1024, false).expect("gapped live snapshot");
    assert_eq!(g_live, b"");
    assert!(g_live_inc);

    gapped.stop();
    let (g_stop, g_stop_inc) = gapped
        .snapshot(1024, true)
        .expect("gapped stopped snapshot");
    assert_eq!(g_stop, b"");
    assert!(g_stop_inc);

    // Late reservation after stop() is excluded and flagged incomplete by snapshot()
    let mut late = channel();
    field(&late, 40, 1);
    field(&late, 32, 1);
    slot(&late, 0, 1, b"first\n");
    late.stop();
    field(&late, 32, 2);
    slot(&late, 1, 1, b"late\n");
    let (l_bytes, l_inc) = late.snapshot(1024, true).expect("late stopped snapshot");
    assert_eq!(l_bytes, b"first\n");
    assert!(l_inc);
}

#[test]
fn stopped_high_water_excludes_late_reservations() {
    let mut channel = channel();
    field(&channel, 40, 1);
    field(&channel, 32, 2);
    slot(&channel, 0, 1, b"first\n");
    slot(&channel, 1, 1, b"second\n");
    channel.stop();
    field(&channel, 32, 3);
    slot(&channel, 2, 1, b"late\n");

    let batch = channel.take(4, true).expect("present handle");
    assert_eq!(batch.bytes, b"first\nsecond\n");
    assert!(!batch.pending);
    assert!(batch.integrity.is_incomplete());
}

#[test]
fn boundary_marker_reports_loss() {
    let mut channel = channel();
    field(&channel, 40, 1);
    field(&channel, 44, 1);
    let batch = channel.take(4, true).expect("present handle");
    assert!(batch.integrity.has_boundary());
    assert!(batch.integrity.is_incomplete());
    field(&channel, 44, 0);
    let corrupt = channel.take(4, true).expect("present handle");
    assert!(corrupt.integrity.has_boundary());
    assert!(corrupt.integrity.is_incomplete());
}

#[test]
fn malformed_slots_and_headers_report_loss() {
    for corruption in [
        "missing-ready",
        "overflow",
        "count",
        "length",
        "state",
        "token",
        "boundary",
    ] {
        let mut channel = channel();
        field(&channel, 40, 1);
        match corruption {
            "missing-ready" => field(&channel, 40, 0),
            "overflow" => field(&channel, 36, 1),
            "count" => field(&channel, 32, 5),
            "length" => {
                field(&channel, 32, 1);
                slot(&channel, 0, 1, b"x");
                field(&channel, HEADER_BYTES + 4, 1025);
            }
            "state" => {
                field(&channel, 32, 1);
                slot(&channel, 0, 2, b"x");
            }
            "token" => field(&channel, 8, 0),
            "boundary" => field(&channel, 44, 2),
            _ => unreachable!(),
        }
        let batch = channel.take(4, true).expect("read corrupt channel");
        assert!(batch.integrity.is_incomplete(), "{corruption}");
        assert_eq!(batch.bytes, b"", "{corruption}");
    }
}
