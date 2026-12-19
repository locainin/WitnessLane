// Decode only complete startup records from the supervisor-owned channel

use std::collections::HashSet;
use std::io;

use super::{Error, ExpectedObject, ObjectRole};

const HEADER: usize = 64;
const SLOT: usize = 512;
const MAX_SLOTS: usize = 8192;

#[derive(Debug)]
pub(super) struct Open {
    pub index: usize,
    pub base: u64,
}

#[derive(Debug)]
pub(super) struct Startup {
    pub opens: Vec<Open>,
    pub vdso_base: u64,
    pub preinit_tid: u32,
    pub count: usize,
}

fn bad() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid loader audit channel")
}
fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().expect("bounded field"))
}
fn u64_at(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(bytes[offset..offset + 8].try_into().expect("bounded field"))
}

// Both snapshots must obey the same channel header rules
fn header(bytes: &[u8]) -> Result<usize, Error> {
    if bytes.len() < HEADER {
        return Err(bad());
    }
    let capacity = usize::try_from(u32_at(bytes, 16)).map_err(|_| bad())?;
    let attempted = usize::try_from(u64_at(bytes, 24)).map_err(|_| bad())?;
    if capacity == 0
        || capacity > MAX_SLOTS
        || bytes.len() != HEADER + capacity * SLOT
        || u64_at(bytes, 0) != 0x3154_5541_4c57
        || u32_at(bytes, 8) != 1
        || usize::try_from(u32_at(bytes, 12)).map_err(|_| bad())? != SLOT
        || u32_at(bytes, 20) != 0
        || u64_at(bytes, 32) != 0
        || u32_at(bytes, 40) != 1
        || u32_at(bytes, 44) != 0
        || bytes[48..HEADER].iter().any(|&byte| byte != 0)
        || attempted == 0
        || attempted > capacity
    {
        return Err(bad());
    }
    Ok(attempted)
}

// Header validation proves each requested slot lies within the input
fn record(bytes: &[u8], index: usize, pid: u32) -> Result<(&[u8], u32, usize), Error> {
    let record = &bytes[HEADER + index * SLOT..HEADER + (index + 1) * SLOT];
    let kind = u32_at(record, 32);
    let length = usize::try_from(u32_at(record, 40)).map_err(|_| bad())?;
    if u64_at(record, 0) != u64::try_from(index + 1).map_err(|_| bad())?
        || !(1..=7).contains(&kind)
        || u32_at(record, 36) != 0
        || length > SLOT - 56
        || u32_at(record, 48) != pid
        || u32_at(record, 52) == 0
        || record[56..56 + length].contains(&0)
        || record[56 + length..].iter().any(|&byte| byte != 0)
    {
        return Err(bad());
    }
    Ok((record, kind, length))
}

#[derive(Default)]
struct StartupState {
    opens: Vec<Open>,
    seen: HashSet<usize>,
    cookies: HashSet<u64>,
    awaiting_open: HashSet<u64>,
    main: Option<u64>,
    vdso: Option<u64>,
    preinit: Option<u32>,
}

impl StartupState {
    fn handle_open(
        &mut self,
        record: &[u8],
        path: &str,
        expected: &[ExpectedObject],
    ) -> Result<(), Error> {
        let cookie = u64_at(record, 8);
        let base = u64_at(record, 16);
        if u64_at(record, 24) != 0
            || u32_at(record, 44) != 0
            || cookie == 0
            || !self.cookies.insert(cookie)
            || (self.main.is_none() && !path.is_empty())
        {
            return Err(bad());
        }
        self.awaiting_open.remove(&cookie);
        if path == "linux-vdso.so.1" {
            if base == 0 || self.vdso.replace(base).is_some() {
                return Err(bad());
            }
            return Ok(());
        }
        let position = expected
            .iter()
            .position(|item| {
                if path.is_empty() {
                    item.role == ObjectRole::Executable
                } else {
                    item.role != ObjectRole::Executable
                        && item.role != ObjectRole::Auditor
                        && item.path == std::path::Path::new(path)
                }
            })
            .ok_or_else(bad)?;
        if !self.seen.insert(position) || (path.is_empty() && self.main.replace(cookie).is_some()) {
            return Err(bad());
        }
        self.opens.push(Open {
            index: position,
            base,
        });
        Ok(())
    }

    fn apply(
        &mut self,
        record: &[u8],
        kind: u32,
        path: &str,
        index: usize,
        attempted: usize,
        expected: &[ExpectedObject],
    ) -> Result<(), Error> {
        let cookie = u64_at(record, 8);
        let base = u64_at(record, 16);
        match kind {
            2 => self.handle_open(record, path, expected),
            // An already-unmapped constructor object cannot be identified at preinit
            3 | 6 => Err(bad()),
            4 => {
                if index + 1 != attempted
                    || Some(cookie) != self.main
                    || base != 0
                    || u64_at(record, 24) != 0
                    || u32_at(record, 44) != 0
                    || !path.is_empty()
                    || !self.awaiting_open.is_empty()
                {
                    return Err(bad());
                }
                self.preinit = Some(u32_at(record, 52));
                Ok(())
            }
            1 => {
                if cookie != 0
                    || base != 0
                    || u64_at(record, 24) != 0
                    || !path.is_empty()
                    || u32_at(record, 44) < 2
                {
                    return Err(bad());
                }
                Ok(())
            }
            5 => {
                if self.main.is_none()
                    || cookie == 0
                    || base != 0
                    || u64_at(record, 24) != 0
                    || !path.is_empty()
                    || u32_at(record, 44) > 2
                {
                    return Err(bad());
                }
                if !self.cookies.contains(&cookie) {
                    self.awaiting_open.insert(cookie);
                }
                Ok(())
            }
            7 => {
                if !self.cookies.contains(&cookie)
                    || base != 0
                    || u64_at(record, 24) != 0
                    || path.is_empty()
                    || ![1, 2, 4, 8, 64, 128].contains(&u32_at(record, 44))
                {
                    return Err(bad());
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

// Reject loss, partial records, foreign processes and records outside the preinit closure
pub(super) fn startup(
    bytes: &[u8],
    pid: u32,
    expected: &[ExpectedObject],
) -> Result<Startup, Error> {
    let attempted = header(bytes)?;
    let mut state = StartupState::default();
    for index in 0..attempted {
        let (record, kind, path_len) = record(bytes, index, pid)?;
        if (kind == 1) != (index == 0) {
            return Err(bad());
        }
        let path = std::str::from_utf8(&record[56..56 + path_len]).map_err(|_| bad())?;
        state.apply(record, kind, path, index, attempted, expected)?;
    }
    if expected.iter().enumerate().any(|(index, item)| {
        item.required && item.role != ObjectRole::Auditor && !state.seen.contains(&index)
    }) {
        return Err(bad());
    }
    Ok(Startup {
        opens: state.opens,
        vdso_base: state.vdso.ok_or_else(bad)?,
        preinit_tid: state.preinit.ok_or_else(bad)?,
        count: attempted,
    })
}

// After preinit, any further open invalidates the snapshot, including loads later closed
pub(super) fn finished(bytes: &[u8], pid: u32, count: usize) -> Result<(), Error> {
    let attempted = header(bytes)?;
    if attempted < count {
        return Err(bad());
    }
    // Immediate exits can skip the loader's shutdown callback even with exit code zero
    let missing_end = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "the program exited without a final loader record",
        )
    };
    if attempted == count {
        return Err(missing_end());
    }
    let mut open = HashSet::new();
    let mut main = None;
    for index in 0..attempted {
        let (record, kind, length) = record(bytes, index, pid)?;
        if (index >= count && kind == 2) || (kind == 6 && index + 1 != attempted) {
            return Err(bad());
        }
        if index + 1 == attempted && kind != 6 {
            return Err(missing_end());
        }
        let cookie = u64_at(record, 8);
        let base = u64_at(record, 16);
        let namespace = u64_at(record, 24);
        let detail = u32_at(record, 44);
        if index < count {
            if kind == 2 {
                open.insert(cookie);
                if length == 0 {
                    main = Some(cookie);
                }
            }
            continue;
        }
        match kind {
            3 if base == 0
                && namespace == 0
                && detail == 0
                && length == 0
                && open.remove(&cookie) => {}
            5 if cookie != 0
                && base == 0
                && namespace == 0
                && detail <= 2
                && length == 0
                && (open.contains(&cookie) || Some(cookie) == main) => {}
            6 if cookie == 0 && base == 0 && namespace == 0 && detail == 0 && length == 0 => {}
            7 if open.contains(&cookie)
                && base == 0
                && namespace == 0
                && length > 0
                && [1, 2, 4, 8, 64, 128].contains(&detail)
                && std::str::from_utf8(&record[56..56 + length]).is_ok() => {}
            _ => return Err(bad()),
        }
    }
    Ok(())
}
