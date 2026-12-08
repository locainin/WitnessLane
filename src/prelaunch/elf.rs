// Read only bounded, uniquely file-backed ELF launch metadata
use std::fmt::Write as _;
use std::io;

const HEADER: usize = 64;
const PROGRAM_HEADER: usize = 56;
const PAGE: u64 = 4096;
const MAX_IMAGE: usize = 512 * 1024 * 1024;
const MAX_STRINGS: usize = 16 * 1024 * 1024;

#[derive(Debug)]
pub(super) struct Image {
    pub kind: u16,
    pub interpreter: Option<String>,
    pub needed: Vec<String>,
    pub soname: Option<String>,
    pub audit: Option<String>,
    pub build_id: Option<String>,
}

fn bad() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid or unsupported ELF image",
    )
}

fn range(bytes: &[u8], start: usize, len: usize) -> io::Result<&[u8]> {
    bytes
        .get(start..start.checked_add(len).ok_or_else(bad)?)
        .ok_or_else(bad)
}

fn u16_at(bytes: &[u8], offset: usize) -> io::Result<u16> {
    witnesslane::private::read_le_u16(bytes, offset).ok_or_else(bad)
}
fn u32_at(bytes: &[u8], offset: usize) -> io::Result<u32> {
    witnesslane::private::read_le_u32(bytes, offset).ok_or_else(bad)
}
fn u64_at(bytes: &[u8], offset: usize) -> io::Result<u64> {
    witnesslane::private::read_le_u64(bytes, offset).ok_or_else(bad)
}
fn size(value: u64) -> io::Result<usize> {
    usize::try_from(value).map_err(|_| bad())
}

#[derive(Clone, Copy)]
struct Load {
    offset: u64,
    address: u64,
    file: u64,
    memory: u64,
}

fn mapped(loads: &[Load], address: u64, len: u64) -> io::Result<usize> {
    let end = address.checked_add(len).ok_or_else(bad)?;
    let mut matches = loads.iter().filter_map(|load| {
        (load.address <= address && end <= load.address.checked_add(load.file)?)
            .then(|| load.offset.checked_add(address - load.address))?
    });
    let first = matches.next().ok_or_else(bad)?;
    if matches.next().is_some() {
        return Err(bad());
    }
    size(first)
}

const fn overlap(a: (usize, usize), b: (usize, usize)) -> bool {
    a.0 < b.1 && b.0 < a.1
}

fn text(bytes: &[u8]) -> io::Result<String> {
    let value = std::str::from_utf8(bytes).map_err(|_| bad())?;
    if value.is_empty() || value.len() > 4096 || value.bytes().any(|byte| byte.is_ascii_control()) {
        return Err(bad());
    }
    Ok(value.to_owned())
}

fn read_notes(content: &[u8], build_id: &mut Option<String>) -> io::Result<()> {
    // GNU build IDs are accepted only once within bounded notes
    if content.len() > 65536 {
        return Err(bad());
    }
    let mut position = 0;
    while position < content.len() {
        let name_len = usize::try_from(u32_at(content, position)?).map_err(|_| bad())?;
        let value_len = usize::try_from(u32_at(content, position + 4)?).map_err(|_| bad())?;
        let note_type = u32_at(content, position + 8)?;
        let name_start = position.checked_add(12).ok_or_else(bad)?;
        let value_start = name_start
            .checked_add(name_len.checked_add(3).ok_or_else(bad)? & !3)
            .ok_or_else(bad)?;
        position = value_start
            .checked_add(value_len.checked_add(3).ok_or_else(bad)? & !3)
            .ok_or_else(bad)?;
        if position > content.len() {
            return Err(bad());
        }
        let name = range(content, name_start, name_len)?;
        let value = range(content, value_start, value_len)?;
        if name == b"GNU\0" && note_type == 3 {
            if build_id.is_some() || !(16..=64).contains(&value.len()) {
                return Err(bad());
            }
            let mut encoded = String::with_capacity(value.len() * 2);
            for byte in value {
                write!(encoded, "{byte:02x}").map_err(|_| bad())?;
            }
            *build_id = Some(encoded);
        }
    }
    Ok(())
}

pub(super) fn read(bytes: &[u8]) -> io::Result<Image> {
    // Require the native ELF layout before reading offsets
    if bytes.len() < HEADER
        || bytes.len() > MAX_IMAGE
        || &bytes[..7] != b"\x7fELF\x02\x01\x01"
        || !matches!(u16_at(bytes, 16)?, 2 | 3)
        || u16_at(bytes, 18)? != 62
        || u32_at(bytes, 20)? != 1
        || usize::from(u16_at(bytes, 52)?) != HEADER
        || usize::from(u16_at(bytes, 54)?) != PROGRAM_HEADER
    {
        return Err(bad());
    }
    let table_start = size(u64_at(bytes, 32)?)?;
    let kind = u16_at(bytes, 16)?;
    let count = usize::from(u16_at(bytes, 56)?);
    if table_start < HEADER || count == 0 || count > 1024 {
        return Err(bad());
    }
    let table_len = count.checked_mul(PROGRAM_HEADER).ok_or_else(bad)?;
    range(bytes, table_start, table_len)?;
    let table = (table_start, table_start + table_len);
    let headers = read_headers(bytes, count, table)?;
    let (needed, soname, audit) = read_dynamic(bytes, table, &headers)?;
    Ok(Image {
        kind,
        interpreter: headers.interpreter,
        needed,
        soname,
        audit,
        build_id: headers.build_id,
    })
}

struct Headers {
    loads: Vec<Load>,
    interpreter: Option<String>,
    interp_range: Option<(usize, usize)>,
    dynamic: Option<(usize, u64, usize)>,
    build_id: Option<String>,
}

fn read_headers(bytes: &[u8], count: usize, table: (usize, usize)) -> io::Result<Headers> {
    let table_start = table.0;
    let mut loads: Vec<Load> = Vec::new();
    let mut interpreter: Option<String> = None;
    let mut interp_range = None;
    let mut dynamic = None;
    let mut build_id = None;
    // Collect the loader path, file mappings, notes and dynamic table
    for index in 0..count {
        let at = table_start + index * PROGRAM_HEADER;
        let kind = u32_at(bytes, at)?;
        if kind == 0 {
            continue;
        }
        let offset = u64_at(bytes, at + 8)?;
        let address = u64_at(bytes, at + 16)?;
        let file = u64_at(bytes, at + 32)?;
        let memory = u64_at(bytes, at + 40)?;
        let align = u64_at(bytes, at + 48)?;
        let start = size(offset)?;
        let length = size(file)?;
        let content = range(bytes, start, length)?;
        address.checked_add(memory).ok_or_else(bad)?;
        if kind == 1 {
            if file > memory
                || offset % PAGE != address % PAGE
                || align > 1 && (!align.is_power_of_two() || offset % align != address % align)
                || loads.last().is_some_and(|last| address < last.address)
            {
                return Err(bad());
            }
            loads.push(Load {
                offset,
                address,
                file,
                memory,
            });
        } else if kind == 3 {
            let span = (start, start + length);
            if interpreter.is_some()
                || !loads.is_empty()
                || length < 2
                || content[length - 1] != 0
                || content[..length - 1].contains(&0)
                || overlap(span, (0, HEADER))
                || overlap(span, table)
            {
                return Err(bad());
            }
            interpreter = Some(text(&content[..length - 1])?);
            interp_range = Some(span);
        } else if kind == 4 {
            read_notes(content, &mut build_id)?;
        } else if kind == 2 {
            if dynamic.is_some()
                || file == 0
                || file > memory
                || file % 16 != 0
                || file / 16 > 65536
            {
                return Err(bad());
            }
            dynamic = Some((start, address, length));
        }
    }
    if loads.is_empty() {
        return Err(bad());
    }
    for pair in loads.windows(2) {
        // Later load segments must not replace an earlier mapped page
        let end = pair[0]
            .address
            .checked_add(pair[0].memory)
            .ok_or_else(bad)?;
        if pair[0].memory != 0
            && end.checked_add(PAGE - 1).ok_or_else(bad)? / PAGE > pair[1].address / PAGE
        {
            return Err(bad());
        }
    }
    Ok(Headers {
        loads,
        interpreter,
        interp_range,
        dynamic,
        build_id,
    })
}

fn read_dynamic(
    bytes: &[u8],
    table: (usize, usize),
    headers: &Headers,
) -> io::Result<(Vec<String>, Option<String>, Option<String>)> {
    let Some((dynamic_start, dynamic_address, dynamic_len)) = headers.dynamic else {
        return Ok((Vec::new(), None, None));
    };
    let dynamic_span = (dynamic_start, dynamic_start + dynamic_len);
    let mut protected = vec![(0, HEADER), table];
    protected.extend(headers.interp_range);
    if mapped(
        &headers.loads,
        dynamic_address,
        u64::try_from(dynamic_len).map_err(|_| bad())?,
    )? != dynamic_start
        || protected.iter().any(|span| overlap(*span, dynamic_span))
    {
        return Err(bad());
    }
    let mut entries = Vec::new();
    let mut terminated = false;
    for at in (dynamic_start..dynamic_start + dynamic_len).step_by(16) {
        let tag = u64_at(bytes, at)?;
        let value = u64_at(bytes, at + 8)?;
        if tag == 0 {
            terminated = true;
            break;
        }
        entries.push((tag, value));
    }
    if !terminated {
        return Err(bad());
    }
    let one = |tag| -> io::Result<Option<u64>> {
        // Repeated singleton tags would make loader behavior ambiguous
        let mut found = entries
            .iter()
            .filter(|entry| entry.0 == tag)
            .map(|entry| entry.1);
        let result = found.next();
        if found.next().is_some() {
            return Err(bad());
        }
        Ok(result)
    };
    // Dynamic search and filtering tags introduce paths outside the planned closure
    if entries.iter().any(|(tag, _)| {
        matches!(
            *tag,
            15 | 29 | 0x6fff_fefa | 0x6fff_fefb | 0x7fff_fffd | 0x7fff_ffff
        )
    }) || one(0x6fff_fffb)?.is_some_and(|flags| flags & 0x800 != 0)
    {
        return Err(bad());
    }
    let string_address = one(5)?.ok_or_else(bad)?;
    let string_len = size(one(10)?.ok_or_else(bad)?)?;
    if string_len == 0 || string_len > MAX_STRINGS {
        return Err(bad());
    }
    let string_start = mapped(
        &headers.loads,
        string_address,
        u64::try_from(string_len).map_err(|_| bad())?,
    )?;
    let strings = range(bytes, string_start, string_len)?;
    let string_span = (string_start, string_start + string_len);
    protected.push(dynamic_span);
    if strings[0] != 0
        || strings[string_len - 1] != 0
        || protected.iter().any(|span| overlap(*span, string_span))
    {
        return Err(bad());
    }
    let lookup = |index: u64| -> io::Result<String> {
        // Strings must end within their uniquely mapped table
        let suffix = strings.get(size(index)?..).ok_or_else(bad)?;
        let end = suffix.iter().position(|byte| *byte == 0).ok_or_else(bad)?;
        text(&suffix[..end])
    };
    let needed = entries
        .iter()
        .filter(|(tag, _)| *tag == 1)
        .map(|(_, index)| lookup(*index))
        .collect::<io::Result<Vec<_>>>()?;
    let soname = one(14)?.map(lookup).transpose()?;
    let audit = one(0x6fff_fefc)?.map(lookup).transpose()?;
    Ok((needed, soname, audit))
}
