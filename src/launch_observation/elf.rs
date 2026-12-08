// Validate the single mapped load segment expected in the Linux x86-64 vDSO
const HEADER: usize = 64;
const PROGRAM_HEADER: usize = 56;
const PROGRAM_LIMIT: usize = 128;

use witnesslane::private::{read_le_u16, read_le_u32, read_le_u64};

fn u16_at(bytes: &[u8], offset: usize) -> Result<u16, ()> {
    read_le_u16(bytes, offset).ok_or(())
}

fn u32_at(bytes: &[u8], offset: usize) -> Result<u32, ()> {
    read_le_u32(bytes, offset).ok_or(())
}

fn u64_at(bytes: &[u8], offset: usize) -> Result<u64, ()> {
    read_le_u64(bytes, offset).ok_or(())
}

pub fn validate(bytes: &[u8]) -> Result<(), ()> {
    // Accept the native 64-bit little-endian shared-object header
    if bytes.len() < HEADER
        || bytes.get(..7) != Some(b"\x7fELF\x02\x01\x01")
        || u16_at(bytes, 16)? != 3
        || u16_at(bytes, 18)? != 62
        || u32_at(bytes, 20)? != 1
        || usize::from(u16_at(bytes, 52)?) != HEADER
        || usize::from(u16_at(bytes, 54)?) != PROGRAM_HEADER
    {
        return Err(());
    }
    let offset = usize::try_from(u64_at(bytes, 32)?).map_err(|_| ())?;
    let count = usize::from(u16_at(bytes, 56)?);
    let end = offset
        .checked_add(count.checked_mul(PROGRAM_HEADER).ok_or(())?)
        .ok_or(())?;
    if offset < HEADER || count == 0 || count > PROGRAM_LIMIT || end > bytes.len() {
        return Err(());
    }
    let mut load = false;
    for index in 0..count {
        let at = offset + index * PROGRAM_HEADER;
        let kind = u32_at(bytes, at)?;
        let flags = u32_at(bytes, at + 4)?;
        let file_offset = u64_at(bytes, at + 8)?;
        let address = u64_at(bytes, at + 16)?;
        let file_size = u64_at(bytes, at + 32)?;
        let mem_size = u64_at(bytes, at + 40)?;
        let alignment = u64_at(bytes, at + 48)?;
        let len = u64::try_from(bytes.len()).map_err(|_| ())?;
        // Reject segment ranges that leave the mapped bytes
        if file_offset.checked_add(file_size).ok_or(())? > len
            || address.checked_add(mem_size).ok_or(())? > len
            || (alignment > 1
                && (!alignment.is_power_of_two() || address % alignment != file_offset % alignment))
        {
            return Err(());
        }
        if kind == 1 {
            if load
                || flags != 5
                || file_offset != 0
                || address != 0
                || file_size > mem_size
                || file_size < u64::try_from(end).map_err(|_| ())?
            {
                return Err(());
            }
            load = true;
        }
    }
    if load { Ok(()) } else { Err(()) }
}
