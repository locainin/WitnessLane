// Owns bounded shared recorder channels and reads committed records
// Treats every value in the shared header and slots as untrusted

use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::FileExt;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU32, Ordering, fence};

use nix::fcntl::{FcntlArg, SealFlag, fcntl};
use nix::sys::memfd::{MFdFlags, memfd_create};

pub const HEADER_BYTES: u64 = 64;
pub const SLOT_BYTES: u64 = 1032;
pub const MAX_SLOTS: u32 = 130_000;
const HEADER_SIZE: usize = 64;
const SLOT_SIZE: usize = 1032;
const SLOT_SIZE_U32: u32 = 1032;
const PAYLOAD_BYTES: usize = 1024;
const BATCH_SLOTS: usize = 64;

#[derive(Clone, Copy, PartialEq, Eq)]
enum PrefixState {
    Open,
    Closed,
}

impl PrefixState {
    const fn is_closed(self) -> bool {
        matches!(self, Self::Closed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Integrity {
    Complete,
    Incomplete,
    ProcessBoundary,
}

impl Integrity {
    const fn classify(incomplete: bool, boundary: bool) -> Self {
        if boundary {
            Self::ProcessBoundary
        } else if incomplete {
            Self::Incomplete
        } else {
            Self::Complete
        }
    }

    pub(crate) const fn is_incomplete(self) -> bool {
        !matches!(self, Self::Complete)
    }

    pub(crate) const fn has_boundary(self) -> bool {
        matches!(self, Self::ProcessBoundary)
    }
}

pub struct Channel {
    file: File,
    token: [u8; 16],
    capacity: u32,
    cursor: u32,
    stopped_at: Option<u32>,
    boundary_seen: bool,
    prefix: PrefixState,
    mapping: NonNull<AtomicU32>,
}

pub struct Batch {
    pub(crate) bytes: Vec<u8>,
    pub(crate) salvage: Vec<Vec<u8>>,
    pub(crate) pending: bool,
    pub(crate) progressed: bool,
    pub(crate) integrity: Integrity,
    next: u32,
    prefix: PrefixState,
}

fn word(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().expect("fixed field"))
}

impl Channel {
    pub(crate) fn new(token: [u8; 16], capacity: u32) -> io::Result<Self> {
        if !cfg!(all(target_os = "linux", target_arch = "x86_64"))
            || capacity == 0
            || capacity > MAX_SLOTS
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Unsupported recorder channel size",
            ));
        }
        let fd = memfd_create(
            "witnesslane-recorder",
            MFdFlags::MFD_CLOEXEC | MFdFlags::MFD_ALLOW_SEALING,
        )
        .map_err(io::Error::from)?;
        let file = File::from(fd);
        let size = HEADER_BYTES + u64::from(capacity) * SLOT_BYTES;
        file.set_len(size)?;
        let mut header = [0_u8; HEADER_SIZE];
        header[..8].copy_from_slice(b"WLCHAN02");
        header[8..24].copy_from_slice(&token);
        header[24..28].copy_from_slice(&capacity.to_le_bytes());
        header[28..32].copy_from_slice(&SLOT_SIZE_U32.to_le_bytes());
        file.write_all_at(&header, 0)?;
        fcntl(
            &file,
            FcntlArg::F_ADD_SEALS(
                SealFlag::F_SEAL_GROW | SealFlag::F_SEAL_SHRINK | SealFlag::F_SEAL_SEAL,
            ),
        )
        .map_err(io::Error::from)?;
        let length = usize::try_from(size).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "Recorder channel is too large")
        })?;
        // SAFETY: The sealed file keeps the mapping valid for the given length
        let mapping = unsafe {
            nix::libc::mmap(
                std::ptr::null_mut(),
                length,
                nix::libc::PROT_READ,
                nix::libc::MAP_SHARED,
                file.as_raw_fd(),
                0,
            )
        };
        if mapping == nix::libc::MAP_FAILED {
            return Err(io::Error::last_os_error());
        }
        let Some(mapping) = NonNull::new(mapping.cast::<AtomicU32>()) else {
            // SAFETY: mmap succeeded at address zero with this exact length
            unsafe { nix::libc::munmap(mapping, length) };
            return Err(io::Error::other("Invalid recorder mapping"));
        };
        Ok(Self {
            file,
            token,
            capacity,
            cursor: 0,
            stopped_at: None,
            boundary_seen: false,
            prefix: PrefixState::Open,
            mapping,
        })
    }

    fn mapped_len(&self) -> usize {
        let size = HEADER_BYTES + u64::from(self.capacity) * SLOT_BYTES;
        usize::try_from(size).expect("validated channel size fits the mapping")
    }

    fn atomic_word(&self, offset: usize) -> u32 {
        let word_size = std::mem::size_of::<AtomicU32>();
        assert!(
            offset.is_multiple_of(word_size)
                && offset.saturating_add(word_size) <= self.mapped_len(),
            "recorder header offset {offset} is misaligned or out of bounds"
        );
        // SAFETY: mmap is page aligned and offset is verified aligned and within the sealed extent
        let slot = unsafe { self.mapping.as_ptr().add(offset / word_size) };
        // SAFETY: slot is aligned and points to a valid AtomicU32 in the sealed read-only mapping
        let word = unsafe { &*slot };
        // Read-only atomic mappings require a relaxed load followed by an acquire fence
        let value = word.load(Ordering::Relaxed);
        fence(Ordering::Acquire);
        value
    }

    pub(crate) const fn file(&self) -> &File {
        &self.file
    }

    pub(crate) fn stop(&mut self) {
        // Freeze a finite drain even if an escaped writer keeps reserving slots
        self.stopped_at = Some(self.atomic_word(32));
    }

    pub(crate) fn take(&mut self, maximum: usize, stopped: bool) -> io::Result<Batch> {
        let mut batch =
            self.read_from(self.cursor, maximum, stopped, self.stopped_at, self.prefix)?;
        // A published boundary cannot be revoked by later header changes
        self.boundary_seen |= batch.integrity.has_boundary();
        if self.boundary_seen {
            batch.integrity = Integrity::ProcessBoundary;
        }
        self.cursor = batch.next;
        self.prefix = batch.prefix;
        Ok(batch)
    }

    pub(crate) fn snapshot(&self, limit: usize, stopped: bool) -> io::Result<(Vec<u8>, bool)> {
        let mut bytes = Vec::new();
        let mut cursor = 0;
        let mut incomplete = false;
        let mut prefix = PrefixState::Open;
        let stopped_at = if stopped {
            Some(self.stopped_at.unwrap_or_else(|| self.atomic_word(32)))
        } else {
            None
        };
        loop {
            let batch = self.read_from(cursor, BATCH_SLOTS, stopped, stopped_at, prefix)?;
            let keep = batch.bytes.len().min(limit.saturating_sub(bytes.len()));
            bytes.extend_from_slice(&batch.bytes[..keep]);
            incomplete |= batch.integrity.is_incomplete();
            if keep != batch.bytes.len() {
                return Ok((bytes, true));
            }
            if !batch.pending || !batch.progressed || batch.prefix.is_closed() {
                return Ok((bytes, incomplete || batch.pending));
            }
            cursor = batch.next;
            prefix = batch.prefix;
        }
    }

    fn read_header_state(
        &self,
        cursor: u32,
        stopped_at: Option<u32>,
    ) -> io::Result<(u32, u32, u32, u32, bool, bool)> {
        let mut header = [0_u8; HEADER_SIZE];
        self.file.read_exact_at(&mut header, 0)?;
        let size = HEADER_BYTES + u64::from(self.capacity) * SLOT_BYTES;
        let reserved = self.atomic_word(32);
        let loss = self.atomic_word(36);
        let ready = self.atomic_word(40);
        // Version 2 uses this one-way word before either channel loss store
        let boundary = self.atomic_word(44);
        let end = stopped_at.unwrap_or(reserved);
        let late_writer = stopped_at.is_some_and(|stopped| reserved != stopped);
        let invalid = self.file.metadata()?.len() != size
            || &header[..8] != b"WLCHAN02"
            || header[8..24] != self.token
            || word(&header, 24) != self.capacity
            || word(&header, 28) != SLOT_SIZE_U32
            || header[48..].iter().any(|&byte| byte != 0)
            || reserved > self.capacity
            || reserved < cursor
            || end > self.capacity
            || end < cursor
            || loss > 1
            || ready > 1
            || boundary > 1;
        Ok((end, loss, ready, boundary, late_writer, invalid))
    }

    fn scan_slot_states(
        &self,
        mapped_offset: usize,
        count: usize,
        stopped: bool,
    ) -> ([u8; BATCH_SLOTS], usize, bool, bool) {
        let mut states = [0_u8; BATCH_SLOTS];
        let mut scanned = 0;
        let mut missing = false;
        let mut invalid_slot = false;
        for (index, state) in states.iter_mut().enumerate().take(count) {
            match self.atomic_word(mapped_offset + index * SLOT_SIZE) {
                1 => *state = 1,
                0 if stopped => missing = true,
                0 => break,
                _ if stopped => invalid_slot = true,
                _ => {
                    invalid_slot = true;
                    break;
                }
            }
            scanned += 1;
        }
        (states, scanned, missing, invalid_slot)
    }

    fn read_from(
        &self,
        cursor: u32,
        maximum: usize,
        stopped: bool,
        stopped_at: Option<u32>,
        mut prefix: PrefixState,
    ) -> io::Result<Batch> {
        let (end, loss, ready, boundary, late_writer, invalid) =
            self.read_header_state(cursor, stopped_at)?;
        if invalid || ready == 0 {
            let closed = prefix.is_closed() || invalid || stopped;
            return Ok(Batch {
                bytes: Vec::new(),
                salvage: Vec::new(),
                pending: !invalid && ready == 0 && !stopped,
                progressed: false,
                integrity: Integrity::classify(
                    invalid || stopped || late_writer || prefix.is_closed(),
                    boundary != 0,
                ),
                next: cursor,
                prefix: if closed {
                    PrefixState::Closed
                } else {
                    PrefixState::Open
                },
            });
        }
        let count = usize::try_from(end - cursor)
            .expect("slot count fits the supported address space")
            .min(maximum)
            .min(BATCH_SLOTS);
        if count == 0 {
            return Ok(Batch {
                bytes: Vec::new(),
                salvage: Vec::new(),
                pending: cursor < end,
                progressed: false,
                integrity: Integrity::classify(
                    loss != 0 || late_writer || prefix.is_closed(),
                    boundary != 0,
                ),
                next: cursor,
                prefix,
            });
        }
        let offset = HEADER_BYTES + u64::from(cursor) * SLOT_BYTES;
        let mapped_offset =
            usize::try_from(offset).expect("validated slot offset fits the mapping");
        let (states, mut scanned, missing, mut invalid_slot) =
            self.scan_slot_states(mapped_offset, count, stopped);
        // Acquire each commit before copying its immutable payload from the file
        let mut slots = vec![0; scanned * SLOT_SIZE];
        self.file.read_exact_at(&mut slots, offset)?;
        let mut bytes = Vec::new();
        let mut salvage = Vec::new();
        for (index, slot) in slots.as_chunks::<SLOT_SIZE>().0.iter().enumerate() {
            if states[index] == 0 {
                prefix = PrefixState::Closed;
                continue;
            }
            let length = usize::try_from(word(slot, 4))
                .expect("slot length fits the supported address space");
            if self.atomic_word(mapped_offset + index * SLOT_SIZE) != 1
                || length == 0
                || length > PAYLOAD_BYTES
            {
                invalid_slot = true;
                prefix = PrefixState::Closed;
                if !stopped {
                    scanned = index;
                    break;
                }
                continue;
            }
            if prefix.is_closed() {
                // Later complete slots can preserve checks but cannot rejoin the prefix
                salvage.push(slot[8..8 + length].to_vec());
            } else {
                bytes.extend_from_slice(&slot[8..8 + length]);
            }
        }
        if invalid_slot {
            prefix = PrefixState::Closed;
        }
        let next = cursor + u32::try_from(scanned).expect("batch size fits in u32");
        Ok(Batch {
            bytes,
            salvage,
            pending: next < end,
            progressed: next != cursor,
            integrity: Integrity::classify(
                loss != 0 || invalid_slot || missing || late_writer || prefix.is_closed(),
                boundary != 0,
            ),
            next,
            prefix,
        })
    }
}

impl Drop for Channel {
    fn drop(&mut self) {
        let length = self.mapped_len();
        // SAFETY: This channel owns the live mapping at this address and length
        unsafe { nix::libc::munmap(self.mapping.as_ptr().cast(), length) };
    }
}
