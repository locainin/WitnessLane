// Stores raw event bytes in a private disk-backed archive
// Enforces retention limits and hashes bytes accepted by the filesystem
// Uses a bounded queue so slow storage cannot stall the supervisor

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, SyncSender},
};
use std::thread;
use std::time::{Duration, Instant};

use nix::sys::statvfs::fstatvfs;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

#[path = "archive/recovery.rs"]
mod recovery;

const ARCHIVE: &str = "events.ndjson";
const PENDING: &str = ".events.ndjson.pending";
const MAX_RUN_DIRECTORIES: usize = 16_384;
// Match the supervisor's maximum packet size when sizing its bounded queue
pub const EVENT_PACKET_BYTES: usize = 8192;
const MAX_SPOOL_QUEUE_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Clone, Copy)]
pub struct ArchiveBudget {
    /// Maximum bytes retained across all archives
    pub aggregate_bytes: u64,
    /// Bytes that must remain available on the filesystem
    pub reserve_bytes: u64,
}

#[derive(Debug, Serialize)]
pub struct ArchiveReceipt {
    /// Number of bytes retained
    pub bytes: u64,
    /// Whether event data was lost or could not be retained
    pub truncated: bool,
    /// SHA-256 digest of the retained bytes
    pub sha256: String,
}

struct ArchiveLock(File);

impl Drop for ArchiveLock {
    fn drop(&mut self) {
        // A child between fork and exec can still have a copy of this open description
        let _ = self.0.unlock();
    }
}

const STATVFS_RECHECK_BYTES: u64 = 1024 * 1024;
const STATVFS_LOW_WATERMARK: u64 = 16 * 1024 * 1024;

pub struct EventArchive {
    file: NamedTempFile,
    destination: PathBuf,
    marker: recovery::Marker,
    lock: ArchiveLock,
    digest: Sha256,
    limit: u64,
    reserve: u64,
    bytes: u64,
    cached_available: u64,
    bytes_since_stat: u64,
    truncated: bool,
}

pub struct PendingArchive {
    file: NamedTempFile,
    destination: PathBuf,
    receipt: ArchiveReceipt,
    marker: recovery::Marker,
    lock: ArchiveLock,
}

/// Holds a published archive until its recording is complete
#[must_use = "keep the archive publication until its manifest is committed"]
pub struct PublishedArchive {
    destination: PathBuf,
    marker: recovery::Marker,
    _lock: ArchiveLock,
}

enum SpoolInput {
    Open {
        send: SyncSender<Vec<u8>>,
        pending: Vec<u8>,
    },
    Closed,
}

pub struct ArchiveSpool {
    input: SpoolInput,
    received: Receiver<io::Result<PendingArchive>>,
    incomplete: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Drop for ArchiveSpool {
    fn drop(&mut self) {
        self.input = SpoolInput::Closed;
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn retained_bytes(root: &Path) -> io::Result<u64> {
    let mut total = 0_u64;
    for (index, entry) in fs::read_dir(root)?.enumerate() {
        if index >= MAX_RUN_DIRECTORIES {
            return Err(io::Error::other(
                "Recording directory exceeds the archive accounting limit",
            ));
        }
        let entry = entry?;
        if !entry.file_type()?.is_dir()
            || uuid::Uuid::try_parse_ascii(entry.file_name().as_encoded_bytes()).is_err()
        {
            continue;
        }
        let directory = recovery::directory(&entry.path())?;
        recovery::recover(&directory)?;
        let folder = recovery::anchor(&directory);
        // Count staging data left by a process killed before publication
        for name in [ARCHIVE, PENDING] {
            match fs::symlink_metadata(folder.join(name)) {
                Ok(info) if info.is_file() && info.nlink() == 1 => {
                    total = total.saturating_add(info.len());
                }
                Ok(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Unexpected archive entry",
                    ));
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
    }
    Ok(total)
}

fn usable_bytes(file: &File) -> io::Result<u64> {
    let volume = fstatvfs(file)?;
    Ok(volume
        .blocks_available()
        .saturating_mul(volume.fragment_size()))
}

impl EventArchive {
    /// Creates an archive within the shared budget and available disk space
    ///
    /// # Errors
    ///
    /// - The archive lock, recovery, or filesystem operations fail
    /// - The budget leaves no usable space
    pub fn create(
        root: &Path,
        run: &Path,
        requested_bytes: u64,
        budget: ArchiveBudget,
    ) -> io::Result<Self> {
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
            .open(root.join(".archive.lock"))?;
        let entry = lock.metadata()?;
        if !entry.is_file() || entry.nlink() != 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid archive accounting lock",
            ));
        }
        lock.try_lock().map_err(io::Error::from)?;
        let lock = ArchiveLock(lock);
        let remaining = budget.aggregate_bytes.saturating_sub(retained_bytes(root)?);
        let directory = recovery::directory(run)?;
        let file = tempfile::Builder::new()
            .prefix(PENDING)
            .rand_bytes(0)
            .tempfile_in(recovery::anchor(&directory))?;
        let marker = recovery::Marker::create(directory, file.as_file())?;
        let initial_available = usable_bytes(file.as_file())?.saturating_sub(budget.reserve_bytes);
        let limit = requested_bytes.min(remaining).min(initial_available);
        if limit == 0 {
            return Err(io::Error::new(
                io::ErrorKind::StorageFull,
                "No disk capacity for an event archive",
            ));
        }
        Ok(Self {
            file,
            destination: run.join(ARCHIVE),
            marker,
            lock,
            digest: Sha256::new(),
            limit,
            reserve: budget.reserve_bytes,
            bytes: 0,
            cached_available: initial_available,
            bytes_since_stat: 0,
            truncated: false,
        })
    }

    /// Returns the maximum number of bytes this archive can retain
    #[must_use]
    pub const fn limit(&self) -> u64 {
        self.limit
    }

    pub(crate) fn stream(mut self, available_buffer_bytes: u64) -> io::Result<ArchiveSpool> {
        let buffer_bytes = usize::try_from(available_buffer_bytes.min(MAX_SPOOL_QUEUE_BYTES))
            .unwrap_or(usize::MAX);
        let buffers = (buffer_bytes / EVENT_PACKET_BYTES).max(1);
        let (send, queue) = mpsc::sync_channel::<Vec<u8>>(buffers);
        let (done, received) = mpsc::sync_channel(1);
        let incomplete = Arc::new(AtomicBool::new(false));
        let lost = Arc::clone(&incomplete);
        let worker = thread::Builder::new()
            .name("witnesslane-archive".into())
            .spawn(move || {
                while let Ok(bytes) = queue.recv() {
                    self.push(&bytes);
                }
                if lost.load(Ordering::Acquire) {
                    self.incomplete();
                }
                let _ = done.send(self.finish());
            })?;
        Ok(ArchiveSpool {
            input: SpoolInput::Open {
                send,
                pending: Vec::with_capacity(EVENT_PACKET_BYTES),
            },
            received,
            incomplete,
            worker: Some(worker),
        })
    }

    pub(crate) const fn incomplete(&mut self) {
        self.truncated = true;
    }

    /// Retains and hashes a bounded prefix of the supplied event bytes
    ///
    /// Marks the archive as truncated if storage cannot accept all the bytes
    pub fn push(&mut self, bytes: &[u8]) {
        if bytes.is_empty() || self.truncated {
            return;
        }
        let needed = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if self.bytes_since_stat >= STATVFS_RECHECK_BYTES
            || self.cached_available < STATVFS_LOW_WATERMARK
            || needed > self.cached_available
        {
            self.cached_available = usable_bytes(self.file.as_file())
                .map_or(0, |capacity| capacity.saturating_sub(self.reserve));
            self.bytes_since_stat = 0;
        }
        let available = self.cached_available;
        let allowed = self.limit.saturating_sub(self.bytes).min(available);
        let count = bytes
            .len()
            .min(usize::try_from(allowed).unwrap_or(usize::MAX));
        let mut remaining = &bytes[..count];
        // Retain and hash only bytes the filesystem actually accepted
        while !remaining.is_empty() {
            match self.file.write(remaining) {
                Ok(0) => break,
                Ok(written) => {
                    self.digest.update(&remaining[..written]);
                    // Each write is bounded by the remaining u64 archive limit
                    let Ok(written_bytes) = u64::try_from(written) else {
                        self.truncated = true;
                        break;
                    };
                    self.bytes += written_bytes;
                    self.bytes_since_stat += written_bytes;
                    self.cached_available = self.cached_available.saturating_sub(written_bytes);
                    remaining = &remaining[written..];
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        self.truncated = count < bytes.len() || !remaining.is_empty();
    }

    /// Finalizes the archive and its receipt before publication
    ///
    /// # Errors
    ///
    /// - The archive cannot be synced or inspected
    /// - The archive size changed unexpectedly
    pub fn finish(self) -> io::Result<PendingArchive> {
        self.file.as_file().sync_all()?;
        if self.file.as_file().metadata()?.len() != self.bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Raw archive changed during capture",
            ));
        }
        Ok(PendingArchive {
            file: self.file,
            destination: self.destination,
            receipt: ArchiveReceipt {
                bytes: self.bytes,
                truncated: self.truncated,
                sha256: format!("{:x}", self.digest.finalize()),
            },
            marker: self.marker,
            lock: self.lock,
        })
    }
}

impl ArchiveSpool {
    pub(crate) fn push(&mut self, mut bytes: &[u8]) {
        let SpoolInput::Open { send, pending } = &mut self.input else {
            return;
        };
        while !bytes.is_empty() {
            let count = bytes.len().min(EVENT_PACKET_BYTES - pending.len());
            pending.extend_from_slice(&bytes[..count]);
            bytes = &bytes[count..];
            if pending.len() != EVENT_PACKET_BYTES {
                continue;
            }
            let packet = std::mem::replace(pending, Vec::with_capacity(EVENT_PACKET_BYTES));
            // Full queues mark missing data instead of blocking the target supervisor
            if send.try_send(packet).is_err() {
                self.incomplete();
                self.input = SpoolInput::Closed;
                return;
            }
        }
    }

    pub(crate) fn incomplete(&self) {
        self.incomplete.store(true, Ordering::Release);
    }

    pub(crate) fn finish(mut self) -> io::Result<PendingArchive> {
        let deadline = Instant::now() + Duration::from_secs(5);
        if let SpoolInput::Open { send, mut pending } =
            std::mem::replace(&mut self.input, SpoolInput::Closed)
            && !pending.is_empty()
        {
            loop {
                match send.try_send(pending) {
                    Ok(()) => break,
                    Err(mpsc::TrySendError::Full(bytes)) if Instant::now() < deadline => {
                        pending = bytes;
                        thread::sleep(Duration::from_millis(1));
                    }
                    Err(mpsc::TrySendError::Full(_)) => {
                        self.incomplete();
                        let _ = self.worker.take();
                        return Err(io::Error::new(
                            io::ErrorKind::TimedOut,
                            "Archive spool did not finish",
                        ));
                    }
                    Err(mpsc::TrySendError::Disconnected(_)) => {
                        self.incomplete();
                        break;
                    }
                }
            }
        }
        let outcome = match self
            .received
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Archive spool did not finish",
            )),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(io::Error::other("Archive spool stopped before finishing"))
            }
        };
        if outcome.is_ok()
            && let Some(worker) = self.worker.take()
        {
            let _ = worker.join();
        } else if outcome.is_err() {
            // Avoid blocking indefinitely in Drop if the spool already timed out
            let _ = self.worker.take();
        }
        outcome
    }
}

impl PendingArchive {
    /// Returns the byte count, truncation status, and digest of the archive
    #[must_use]
    pub const fn receipt(&self) -> &ArchiveReceipt {
        &self.receipt
    }

    /// Publishes an archive while retaining its recovery guard
    ///
    /// # Errors
    ///
    /// - The destination already exists
    /// - A publication operation fails
    pub fn publish(self) -> io::Result<PublishedArchive> {
        self.file
            .persist_noclobber(self.marker.path().join(ARCHIVE))
            .map_err(|error| error.error)?;
        self.marker.sync()?;
        Ok(PublishedArchive {
            destination: self.destination,
            marker: self.marker,
            _lock: self.lock,
        })
    }
}

impl PublishedArchive {
    /// Keeps the archive once its recording manifest exists
    ///
    /// # Errors
    ///
    /// - The manifest is missing or is not a regular file
    /// - The directory cannot be synced
    pub fn commit(mut self) -> io::Result<PathBuf> {
        self.marker.complete()?;
        Ok(self.destination)
    }
}
