// Samples supported wait evidence from a supervised Linux target
// Reads owned process state when the capture deadline is reached
// Returns only relationships supported by the collected evidence

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum WaitSamplingFailure {
    #[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
    UnsupportedHost,
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    NoFutexSleeper,
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    NoMutexRecords,
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    SnapshotRejected,
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    JournalLimit,
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    SampleFailed,
}

pub type WaitSample = Result<String, WaitSamplingFailure>;

/// Returns the active byte length written to the pre-sized native journal file.
///
/// # Errors
///
/// Returns an error if seeking or querying file metadata fails.
#[cfg(test)]
pub fn journal_size(mut journal: &std::fs::File) -> std::io::Result<u64> {
    use std::io::Seek;

    // The journal is pre-sized, while its shared write position tracks used bytes
    let position = journal.stream_position()?;
    Ok(position.min(journal.metadata()?.len()))
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "wait_snapshot/readings.rs"]
pub mod readings;

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "wait_snapshot/ranges.rs"]
pub mod ranges;

// The supervisor samples only its own unreaped target, at the deadline
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod linux {
    use std::fs::{self, File};
    use std::io::Read;
    use std::os::fd::{AsFd, AsRawFd, OwnedFd};
    use std::os::unix::fs::FileExt;
    use std::path::{Path, PathBuf};
    use std::process::Child;
    use std::time::{Duration, Instant};

    use super::ranges::registered;
    use super::readings::{Task, stable_words};
    use super::{WaitSample, WaitSamplingFailure};
    use nix::poll::{PollFd, PollFlags, poll};
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};

    const MAX_PROBE_BYTES: u64 = 2 * 1024 * 1024;
    const MAX_EMBEDDED_BYTES: u64 = 192 * 1024;
    const MAX_REPORT_BYTES: usize = 262_144;

    fn field(path: &Path, name: &str) -> Option<String> {
        let mut value = String::new();
        File::open(path.join(name))
            .ok()?
            .take(4097)
            .read_to_string(&mut value)
            .ok()?;
        (value.len() <= 4096).then(|| value.trim().to_owned())
    }

    fn alive(pidfd: &OwnedFd) -> bool {
        let mut descriptors = [PollFd::new(pidfd.as_fd(), PollFlags::POLLIN)];
        loop {
            match poll(&mut descriptors, 0_u8) {
                Err(nix::errno::Errno::EINTR) => {}
                other => return other == Ok(0),
            }
        }
    }

    fn tasks(proc_dir: &Path, pid: u32) -> Option<Vec<Task>> {
        let mut tasks = Vec::new();
        for entry in fs::read_dir(proc_dir.join("task")).ok()? {
            let entry = entry.ok()?;
            let path = entry.path();
            // Descendants are outside this single-process witness
            if tasks.len() >= 128 || !field(&path, "children")?.is_empty() {
                return None;
            }
            tasks.push(Task {
                pid,
                tid: entry.file_name().to_str()?.parse().ok()?,
                state: field(&path, "stat")?.rsplit_once(") ")?.1.chars().next()?,
                wchan: field(&path, "wchan")?,
                syscall: field(&path, "syscall")?,
            });
        }
        tasks.sort_by_key(|task| task.tid);
        (!tasks.is_empty()).then_some(tasks)
    }

    fn freeze(
        proc_dir: &Path,
        pid: u32,
        before: &[Task],
        stop: impl FnOnce() -> std::io::Result<()>,
    ) -> Option<Vec<Task>> {
        // Normal deadline cleanup kills and reaps this child even if sampling fails
        stop().ok()?;
        let started = Instant::now();
        loop {
            let stopped = tasks(proc_dir, pid)?;
            if !before
                .iter()
                .map(|t| t.tid)
                .eq(stopped.iter().map(|t| t.tid))
            {
                return None;
            }
            // Allow an exited zombie leader while at least one live worker is stopped
            if stopped.iter().all(|t| matches!(t.state, 'T' | 't' | 'Z'))
                && stopped.iter().any(|t| matches!(t.state, 'T' | 't'))
            {
                return Some(stopped);
            }
            if started.elapsed() >= Duration::from_millis(100) {
                return None;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn futex_words(
        before: &[Task],
        stopped: &[Task],
        ranges: &[(u64, u64)],
        memory: &File,
    ) -> Result<Vec<Value>, WaitSamplingFailure> {
        use WaitSamplingFailure::SampleFailed;
        let mut words = Vec::new();
        for (earlier, task) in before.iter().zip(stopped) {
            if earlier.state != 'S'
                || !matches!(task.state, 'T' | 't')
                || !earlier.wchan.contains("futex")
            {
                continue;
            }
            let mut fields = task.syscall.split_ascii_whitespace();
            if fields.next().and_then(|number| number.parse::<i64>().ok())
                != Some(nix::libc::SYS_futex)
            {
                continue;
            }
            let address = fields
                .next()
                .and_then(|value| value.strip_prefix("0x"))
                .and_then(|value| u64::from_str_radix(value, 16).ok())
                .ok_or(SampleFailed)?;
            // Copy one aligned futex word inside a recorded mutex, never a pointer payload
            if address % 4 != 0
                || !ranges.iter().any(|&(lo, hi)| {
                    address >= lo && address.checked_add(4).is_some_and(|end| end <= hi)
                })
            {
                continue;
            }
            let mut bytes = [0; 4];
            memory
                .read_exact_at(&mut bytes, address)
                .map_err(|_| SampleFailed)?;
            words.push(json!({"pid":task.pid,"tid":task.tid,"address":address.to_string(),"word":u32::from_ne_bytes(bytes)}));
        }
        Ok(words)
    }

    pub(super) fn snapshot(
        child: &Child,
        pidfd: &OwnedFd,
        proc_root: &Path,
        mut journal: impl FnMut(bool) -> std::io::Result<(Vec<u8>, bool)>,
        stop: impl FnOnce() -> std::io::Result<()>,
    ) -> WaitSample {
        use WaitSamplingFailure::{
            JournalLimit, NoFutexSleeper, NoMutexRecords, SampleFailed, SnapshotRejected,
        };
        let pid = child.id();
        let (initial, incomplete) = journal(false).map_err(|_| SampleFailed)?;
        let size = u64::try_from(initial.len()).map_err(|_| JournalLimit)?;
        if incomplete {
            return Err(JournalLimit);
        }
        if size == 0 {
            return Err(NoMutexRecords);
        }
        if size > MAX_PROBE_BYTES {
            return Err(JournalLimit);
        }
        // Check both sides of the open so a reused PID cannot bind this directory
        if !alive(pidfd) {
            return Err(SampleFailed);
        }
        let directory = File::open(proc_root.join(pid.to_string())).map_err(|_| SampleFailed)?;
        if !alive(pidfd) {
            return Err(SampleFailed);
        }
        // This descriptor continues to name the opened process after a PID is reused
        let proc_dir = PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()));
        let before = tasks(&proc_dir, pid).ok_or(SampleFailed)?;
        if !before
            .iter()
            .any(|t| t.state == 'S' && t.wchan.contains("futex"))
        {
            return Err(NoFutexSleeper);
        }
        let stopped = freeze(&proc_dir, pid, &before, stop).ok_or(SampleFailed)?;
        let (bytes, incomplete) = journal(true).map_err(|_| SampleFailed)?;
        let size = u64::try_from(bytes.len()).map_err(|_| JournalLimit)?;
        if incomplete || size > MAX_PROBE_BYTES {
            return Err(JournalLimit);
        }
        let probes = String::from_utf8(bytes).map_err(|_| SampleFailed)?;
        let ranges = registered(&probes, pid).ok_or(SampleFailed)?;
        if ranges.is_empty() {
            return Err(SnapshotRejected);
        }
        // Open memory via a live stopped task because a zombie leader releases its mm
        let live_tid = stopped
            .iter()
            .find(|task| matches!(task.state, 'T' | 't'))
            .ok_or(SampleFailed)?
            .tid;
        let memory = File::open(proc_dir.join("task").join(live_tid.to_string()).join("mem"))
            .map_err(|_| SampleFailed)?;
        let (stopped, words) = stable_words(stopped, |reading| {
            let words = futex_words(&before, reading, &ranges, &memory)?;
            Ok((tasks(&proc_dir, pid).ok_or(SampleFailed)?, words))
        })?;
        if words.is_empty() {
            return Err(SnapshotRejected);
        }
        let embedded = if size <= MAX_EMBEDDED_BYTES {
            let raw = json!({"schemaVersion":1,"probes":&probes,"streamComplete":true,
                "snapshot":{"architecture":"x64","pid":pid,"before":&before,"tasks":&stopped},"futexWords":&words}).to_string();
            (raw.len() <= MAX_REPORT_BYTES).then_some(raw)
        } else {
            None
        };
        let raw = embedded.unwrap_or_else(|| {
            // A long witness refers to the exact complete journal kept with the recording
            let digest = format!("{:x}", Sha256::digest(probes.as_bytes()));
            json!({"schemaVersion":2,"journalBytes":size,"journalSha256":digest,"streamComplete":true,
                "snapshot":{"architecture":"x64","pid":pid,"before":before,"tasks":stopped},"futexWords":words}).to_string()
        });
        if raw.len() > MAX_REPORT_BYTES || !alive(pidfd) {
            return Err(SampleFailed);
        }
        Ok(raw)
    }
}

/// Captures a frozen Linux wait snapshot at the capture deadline from a journal file.
///
/// # Errors
///
/// Returns a [`WaitSamplingFailure`] if the target cannot be frozen or lacks supported wait evidence.
#[cfg(test)]
pub fn at_deadline(
    child: &std::process::Child,
    pidfd: &std::os::fd::OwnedFd,
    journal: &std::fs::File,
    stop: impl FnOnce() -> std::io::Result<()>,
) -> WaitSample {
    use std::os::unix::fs::FileExt;
    at_deadline_with(
        child,
        pidfd,
        |_| {
            let size = journal_size(journal)?;
            let length =
                usize::try_from(size.min(2 * 1024 * 1024 + 1)).map_err(std::io::Error::other)?;
            let mut bytes = vec![0; length];
            journal.read_exact_at(&mut bytes, 0)?;
            Ok((bytes, false))
        },
        stop,
    )
}

/// Captures a frozen Linux wait snapshot at the capture deadline using a custom journal reader.
///
/// # Errors
///
/// Returns a [`WaitSamplingFailure`] if the target cannot be frozen or lacks supported wait evidence.
pub fn at_deadline_with(
    child: &std::process::Child,
    pidfd: &std::os::fd::OwnedFd,
    journal: impl FnMut(bool) -> std::io::Result<(Vec<u8>, bool)>,
    stop: impl FnOnce() -> std::io::Result<()>,
) -> WaitSample {
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        linux::snapshot(child, pidfd, std::path::Path::new("/proc"), journal, stop)
    }
    #[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
    {
        let _ = (child, pidfd, journal, stop);
        Err(WaitSamplingFailure::UnsupportedHost)
    }
}

/// Captures a frozen Linux wait snapshot against a specified `/proc` root directory.
///
/// # Errors
///
/// Returns a [`WaitSamplingFailure`] if the target cannot be frozen or lacks supported wait evidence.
#[cfg(all(test, target_os = "linux", target_arch = "x86_64"))]
pub fn at_deadline_with_root(
    child: &std::process::Child,
    pidfd: &std::os::fd::OwnedFd,
    proc_root: &std::path::Path,
    journal: impl FnMut(bool) -> std::io::Result<(Vec<u8>, bool)>,
    stop: impl FnOnce() -> std::io::Result<()>,
) -> WaitSample {
    linux::snapshot(child, pidfd, proc_root, journal, stop)
}
