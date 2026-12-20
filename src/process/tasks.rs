// Observe only the owned child's exec, thread and exit records through Linux perf
// A legacy kernel or restrictive perf policy leaves the compiler proof unchanged

use nix::libc;
use std::collections::BTreeSet;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU64, Ordering};

// Linux x86-64 UAPI, perf_event_attr version 3 and perf_event_mmap_page
const PAGE: usize = 4096;
const CAPACITY: usize = 16 * PAGE;
const HEADER: usize = 1024;
const SAMPLE_TIME: u64 = 1 << 2;
const SAMPLE_ID_ALL: u64 = 1 << 18;
const USE_CLOCK_ID: u64 = 1 << 25;
const EXCLUDE_KERNEL: u64 = 1 << 5;
const INHERIT: u64 = 1 << 1;
const COMM: u64 = 1 << 9;
const TASK: u64 = 1 << 13;
const COMM_EXEC: u64 = 1 << 24;

fn event(pid: i32, cpu: i32) -> Option<OwnedFd> {
    // PERF_TYPE_SOFTWARE / PERF_COUNT_SW_DUMMY records lifecycle metadata without sampling
    let mut attr = [0_u64; 12];
    attr[0] = 1 | (96 << 32);
    attr[1] = 9;
    // Append a common monotonic timestamp to every task record for cross-CPU ordering
    attr[3] = SAMPLE_TIME;
    attr[5] = EXCLUDE_KERNEL | INHERIT | COMM | TASK | COMM_EXEC | SAMPLE_ID_ALL | USE_CLOCK_ID;
    attr[11] = u64::try_from(libc::CLOCK_MONOTONIC).ok()? << 32;
    // SAFETY: attr is an aligned, initialized 96-byte v3 structure, with PERF_FLAG_FD_CLOEXEC
    let raw = unsafe {
        libc::syscall(
            libc::SYS_perf_event_open,
            attr.as_mut_ptr(),
            pid,
            cpu,
            -1,
            8,
        )
    };
    if raw < 0 {
        return None;
    }
    // SAFETY: a successful perf_event_open returns an owned descriptor
    Some(unsafe { OwnedFd::from_raw_fd(i32::try_from(raw).ok()?) })
}

pub struct Monitor {
    pid: u32,
    rings: Vec<Ring>,
}

struct Ring {
    ring: NonNull<u8>,
    _event: OwnedFd,
}

// SAFETY: ownership of the mapping moves once from the broker to the supervisor.
// Only the kernel writes records and reading is limited to the published prefix
unsafe impl Send for Ring {}

impl Drop for Ring {
    fn drop(&mut self) {
        // SAFETY: this object exclusively owns the mapping created in attach
        unsafe { libc::munmap(self.ring.as_ptr().cast(), PAGE + CAPACITY) };
    }
}

pub(super) fn observer(enabled: bool) -> impl Fn(&OwnedFd) -> Option<Monitor> {
    move |fd| if enabled { Monitor::attach(fd) } else { None }
}

impl Monitor {
    pub(crate) fn attach(pidfd: &OwnedFd) -> Option<Self> {
        // The child is blocked in the pidfd handshake until this function returns
        let info =
            std::fs::read_to_string(format!("/proc/self/fdinfo/{}", pidfd.as_raw_fd())).ok()?;
        let pid = info
            .lines()
            .find_map(|line| line.strip_prefix("Pid:\t"))?
            .trim()
            .parse::<u32>()
            .ok()?;
        if pid == 0 {
            return None;
        }
        let target = i32::try_from(pid).ok()?;
        // Inherited writers can exit concurrently on different CPUs. A single
        // redirected ring can lose their records even when it is almost empty
        let possible = std::fs::read_to_string("/sys/devices/system/cpu/possible").ok()?;
        let range = possible.trim();
        let last = range
            .strip_prefix("0-")
            .unwrap_or(range)
            .parse::<i32>()
            .ok()?;
        // Require the entire CPU range and bound descriptor and mapping use
        if !(0..256).contains(&last) || (last != 0 && !range.starts_with("0-")) {
            return None;
        }
        let rings = (0..=last)
            .map(|cpu| Ring::attach(target, cpu))
            .collect::<Option<_>>()?;
        Some(Self { pid, rings })
    }

    pub(crate) fn record(self, output: &mut super::Result) {
        if matches!(output.termination, super::Termination::Exited(0))
            && output.process_boundary_marker == Some(false)
            && let Some(receipt) = output.launch_receipt.as_mut()
            && let Some(threads) = self.finish(output.pid)
        {
            receipt["taskHistory"] = serde_json::json!({
                "version": 1, "producer": "linux-perf",
                "threads": threads.iter().map(u32::to_string).collect::<Vec<_>>()
            });
        }
    }

    pub(crate) fn finish(self, pid: u32) -> Option<Vec<u32>> {
        if self.pid != pid {
            return None;
        }
        let streams = self
            .rings
            .iter()
            .map(Ring::records)
            .collect::<Option<Vec<_>>>()?;
        single_process(pid, &streams)
    }
}

impl Ring {
    fn attach(target: i32, cpu: i32) -> Option<Self> {
        let fd = event(target, cpu)?;
        // SAFETY: the kernel supplies the mapping and validates the perf descriptor and size
        let base = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                PAGE + CAPACITY,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                fd.as_raw_fd(),
                0,
            )
        };
        if base == libc::MAP_FAILED {
            return None;
        }
        Some(Self {
            ring: NonNull::new(base.cast())?,
            _event: fd,
        })
    }

    fn records(&self) -> Option<&[u8]> {
        let field = |offset| {
            // SAFETY: all metadata offsets are aligned and inside the mapped header page
            unsafe { AtomicU64::from_ptr(self.ring.as_ptr().add(HEADER + offset).cast()) }
                .load(Ordering::Acquire)
        };
        let head = usize::try_from(field(0)).ok()?;
        // Never advance data_tail. Reject a full ring even if a loss marker could not fit
        if field(8) != 0
            || field(16) != PAGE as u64
            || field(24) != CAPACITY as u64
            || head >= CAPACITY - 64
        {
            return None;
        }
        // SAFETY: the acquire load above publishes these bytes. The forward, non-overwriting
        // ring cannot recycle them while data_tail remains at zero
        let records = unsafe { std::slice::from_raw_parts(self.ring.as_ptr().add(PAGE), head) };
        Some(records)
    }
}

// Merge complete records only. The sample ID trailer is separate from the event body
pub fn single_process(pid: u32, streams: &[&[u8]]) -> Option<Vec<u32>> {
    let mut entries = Vec::new();
    for mut bytes in streams.iter().copied() {
        while !bytes.is_empty() {
            let size = usize::from(u16::from_ne_bytes(bytes.get(6..8)?.try_into().ok()?));
            if !(32..=48).contains(&size) || !size.is_multiple_of(8) {
                return None;
            }
            let (packet, rest) = bytes.split_at_checked(size)?;
            let (record, timestamp) = packet.split_at(size - 8);
            entries.push((u64::from_ne_bytes(timestamp.try_into().ok()?), record));
            bytes = rest;
        }
    }
    entries.sort_by_key(|&(time, _)| time);
    let mut seen = BTreeSet::new();
    let mut live = BTreeSet::new();
    for (_, record) in entries {
        let kind = u32::from_ne_bytes(record.get(..4)?.try_into().ok()?);
        let misc = u16::from_ne_bytes(record.get(4..6)?.try_into().ok()?);
        let size = record.len();
        let word = |i| Some(u32::from_ne_bytes(record.get(i..i + 4)?.try_into().ok()?));
        if word(8)? != pid {
            return None;
        }
        match kind {
            // Only the initial exec may replace the process image
            3 if size >= 24 && misc == 1 << 13 && seen.is_empty() && word(12)? == pid => {
                seen.insert(pid);
                live.insert(pid);
            }
            3 if size >= 24 && misc == 0 && live.contains(&word(12)?) => {}
            7 if size == 32 && word(12)? == pid && live.contains(&word(20)?) => {
                let tid = word(16)?;
                if tid == 0 || seen.len() >= 1024 || !seen.insert(tid) {
                    return None;
                }
                live.insert(tid);
            }
            // A leader can exit before another thread finishes its kernel teardown
            4 if size == 32 && live.remove(&word(16)?) => {}
            // Includes PERF_RECORD_LOST, unknown formats and records from another process
            _ => return None,
        }
    }
    (live.is_empty() && !seen.is_empty()).then(|| seen.into_iter().collect())
}
