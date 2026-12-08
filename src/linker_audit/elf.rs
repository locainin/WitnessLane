// Reject embedded LTO sections in bounded native linker inputs

use std::io;

use super::invalid;
use witnesslane::private::{read_le_u16, read_le_u32, read_le_u64};

fn u16_at(bytes: &[u8], offset: usize) -> io::Result<u16> {
    read_le_u16(bytes, offset).ok_or_else(|| invalid("Invalid ELF input"))
}

fn u32_at(bytes: &[u8], offset: usize) -> io::Result<u32> {
    read_le_u32(bytes, offset).ok_or_else(|| invalid("Invalid ELF input"))
}

fn u64_at(bytes: &[u8], offset: usize) -> io::Result<u64> {
    read_le_u64(bytes, offset).ok_or_else(|| invalid("Invalid ELF input"))
}

fn bounded(value: u64) -> io::Result<usize> {
    usize::try_from(value).map_err(|_| invalid("Invalid ELF input"))
}

pub(super) fn reject_lto(bytes: &[u8]) -> io::Result<()> {
    if !bytes.starts_with(b"\x7fELF") {
        return Ok(());
    }
    // The qualified linker accepts 64-bit little-endian Linux objects
    if bytes.len() < 64 || bytes.get(..7) != Some(b"\x7fELF\x02\x01\x01") {
        return Err(invalid("Unsupported ELF input"));
    }
    let offset = bounded(u64_at(bytes, 40)?)?;
    let mut count = usize::from(u16_at(bytes, 60)?);
    let mut names_index = usize::from(u16_at(bytes, 62)?);
    if offset == 0 && count == 0 && names_index == 0 {
        return Ok(());
    }
    if offset == 0 || u16_at(bytes, 58)? != 64 {
        return Err(invalid("Invalid ELF section table"));
    }
    // ELF stores extended counts in section zero when they exceed 16 bits
    if count == 0 {
        count = bounded(u64_at(
            bytes,
            offset
                .checked_add(32)
                .ok_or_else(|| invalid("Invalid ELF section table"))?,
        )?)?;
    }
    if names_index == 0xffff {
        names_index = usize::try_from(u32_at(
            bytes,
            offset
                .checked_add(40)
                .ok_or_else(|| invalid("Invalid ELF section table"))?,
        )?)
        .map_err(|_| invalid("Invalid ELF section table"))?;
    }
    let end = offset
        .checked_add(
            count
                .checked_mul(64)
                .ok_or_else(|| invalid("Invalid ELF section table"))?,
        )
        .ok_or_else(|| invalid("Invalid ELF section table"))?;
    if count == 0 || count > 131_072 || end > bytes.len() || names_index >= count {
        return Err(invalid("Invalid ELF section table"));
    }
    if names_index == 0 {
        return Ok(());
    }
    let names_header = offset + names_index * 64;
    if u32_at(bytes, names_header + 4)? != 3 {
        return Err(invalid("Invalid ELF section names"));
    }
    let begin = bounded(u64_at(bytes, names_header + 24)?)?;
    let size = bounded(u64_at(bytes, names_header + 32)?)?;
    let end = begin
        .checked_add(size)
        .ok_or_else(|| invalid("Invalid ELF section names"))?;
    let names = bytes
        .get(begin..end)
        .ok_or_else(|| invalid("Invalid ELF section names"))?;
    // A terminated table makes every in-range name safe to compare without repeated scans
    if names.first() != Some(&0) || names.last() != Some(&0) {
        return Err(invalid("Invalid ELF section names"));
    }
    for index in 0..count {
        let name = usize::try_from(u32_at(bytes, offset + index * 64)?)
            .map_err(|_| invalid("Invalid ELF section names"))?;
        let name = names
            .get(name..)
            .filter(|name| !name.is_empty())
            .ok_or_else(|| invalid("Invalid ELF section names"))?;
        // Rust sysroot rlibs carry `.llvmbc` metadata even without LTO; only `.llvm.lto` signals fat LTO objects
        if name.starts_with(b".llvm.lto\0") {
            return Err(invalid("Link-time optimization is unsupported"));
        }
    }
    Ok(())
}
