// Read the supported glibc cache without running the interpreter or target
use std::collections::{HashMap, hash_map::Entry};
use std::io;
use std::path::{Path, PathBuf};

fn bad() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid or ambiguous loader cache",
    )
}

fn u32_at(bytes: &[u8], offset: usize) -> io::Result<u32> {
    Ok(u32::from_le_bytes(
        bytes
            .get(offset..offset + 4)
            .ok_or_else(bad)?
            .try_into()
            .map_err(|_| bad())?,
    ))
}

fn u64_at(bytes: &[u8], offset: usize) -> io::Result<u64> {
    Ok(u64::from_le_bytes(
        bytes
            .get(offset..offset + 8)
            .ok_or_else(bad)?
            .try_into()
            .map_err(|_| bad())?,
    ))
}

pub(super) struct Cache<'a> {
    entries: HashMap<&'a str, Option<&'a str>>,
}

impl<'a> Cache<'a> {
    pub fn new(bytes: &'a [u8]) -> io::Result<Self> {
        if bytes.len() < 48 || &bytes[..20] != b"glibc-ld.so.cache1.1" {
            return Err(bad());
        }
        let count = usize::try_from(u32_at(bytes, 20)?).map_err(|_| bad())?;
        let length = usize::try_from(u32_at(bytes, 24)?).map_err(|_| bad())?;
        if count == 0
            || count > 65536
            || length == 0
            || length > 32 * 1024 * 1024
            || ![0, 2].contains(&u32_at(bytes, 28)?)
            || bytes[36..48].iter().any(|byte| *byte != 0)
        {
            return Err(bad());
        }
        let start = 48_usize
            .checked_add(count.checked_mul(24).ok_or_else(bad)?)
            .ok_or_else(bad)?;
        let end = start.checked_add(length).ok_or_else(bad)?;
        if end > bytes.len() {
            return Err(bad());
        }
        let string = |offset: u32, limit: usize| -> io::Result<&'a str> {
            let offset = usize::try_from(offset).map_err(|_| bad())?;
            if !(start..end).contains(&offset) {
                return Err(bad());
            }
            let suffix = &bytes[offset..end];
            let length = suffix
                .iter()
                .take(limit + 1)
                .position(|byte| *byte == 0)
                .ok_or_else(bad)?;
            if length == 0 {
                return Err(bad());
            }
            std::str::from_utf8(&suffix[..length]).map_err(|_| bad())
        };
        let mut entries = HashMap::new();
        // Index once so every dependency lookup stays bounded
        for index in 0..count {
            let at = 48 + index * 24;
            let name = string(u32_at(bytes, at + 4)?, 255)?;
            let path = string(u32_at(bytes, at + 8)?, 4096)?;
            if u32_at(bytes, at)? != 0x303 {
                continue;
            }
            let candidate =
                (u32_at(bytes, at + 12)? == 0 && u64_at(bytes, at + 16)? == 0).then_some(path);
            match entries.entry(name) {
                Entry::Vacant(slot) => {
                    slot.insert(candidate);
                }
                Entry::Occupied(mut slot) => {
                    slot.insert(None);
                }
            }
        }
        Ok(Self { entries })
    }

    pub fn resolve(&self, name: &str) -> io::Result<PathBuf> {
        let path = self.entries.get(name).copied().flatten().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("loader cache cannot uniquely resolve {name}"),
            )
        })?;
        let path = Path::new(path);
        if !super::profile::clean_path(path) {
            return Err(bad());
        }
        Ok(path.to_owned())
    }
}
