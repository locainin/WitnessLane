// Extracts identities from LLD's bounded reproduction archive
// Accepts only regular USTAR entries with safe absolute source paths

use std::collections::BTreeSet;
use std::io::{self, Cursor, Read};
use std::path::{Component, Path};

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{inputs, invalid};

#[derive(Serialize)]
pub struct Input {
    pub path: String,
    pub sha256: String,
}

fn field(bytes: &[u8]) -> io::Result<&str> {
    let end = bytes
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end]).map_err(|_| invalid("Invalid linker archive header"))
}

fn octal(bytes: &[u8]) -> io::Result<u64> {
    let value = field(bytes)?.trim();
    u64::from_str_radix(value, 8).map_err(|_| invalid("Invalid linker archive number"))
}

pub fn read(path: &Path, limit: u64) -> io::Result<(Vec<Input>, String)> {
    // Parse and hash the same stable snapshot of the reproduction archive
    let archive = inputs::read_stable(path, limit)?;
    if archive.len() % 512 != 0 {
        return Err(invalid("Invalid linker archive length"));
    }
    let archive_sha256 = format!("{:x}", Sha256::digest(&archive));
    let mut file = Cursor::new(&archive);
    let mut names = BTreeSet::new();
    let mut result = Vec::new();
    let mut zero_blocks = 0;
    loop {
        let mut header = [0_u8; 512];
        file.read_exact(&mut header)?;
        if header.iter().all(|byte| *byte == 0) {
            zero_blocks += 1;
            if zero_blocks == 2 {
                break;
            }
            continue;
        }
        if zero_blocks != 0 || !matches!(header[156], 0 | b'0') || &header[257..262] != b"ustar" {
            return Err(invalid("Unsupported linker archive entry"));
        }
        let checksum: u64 = header
            .iter()
            .enumerate()
            .map(|(index, byte)| {
                if (148..156).contains(&index) {
                    u64::from(b' ')
                } else {
                    u64::from(*byte)
                }
            })
            .sum();
        if octal(&header[148..156])? != checksum {
            return Err(invalid("Invalid linker archive checksum"));
        }
        let name = field(&header[..100])?;
        let prefix = field(&header[345..500])?;
        let name = if prefix.is_empty() {
            name.to_owned()
        } else {
            format!("{prefix}/{name}")
        };
        if !names.insert(name.clone()) || names.len() > 4098 {
            return Err(invalid("Duplicate or excessive linker archive entries"));
        }
        let relative = name
            .strip_prefix("reproduce/")
            .ok_or_else(|| invalid("Invalid linker archive root"))?;
        if relative.is_empty()
            || Path::new(relative)
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(invalid("Invalid linker archive path"));
        }
        let size = octal(&header[124..136])?;
        if size > 256 * 1024 * 1024 {
            return Err(invalid("Linker archive input exceeds its limit"));
        }
        let start = usize::try_from(file.position())
            .map_err(|_| invalid("Invalid linker archive offset"))?;
        let size = usize::try_from(size).map_err(|_| invalid("Linker input is too large"))?;
        let end = start
            .checked_add(size)
            .ok_or_else(|| invalid("Invalid linker archive length"))?;
        let bytes = archive
            .get(start..end)
            .ok_or_else(|| invalid("Invalid linker archive length"))?;
        let padding = (512 - size % 512) % 512;
        let next = end
            .checked_add(padding)
            .ok_or_else(|| invalid("Invalid linker archive length"))?;
        if next > archive.len() {
            return Err(invalid("Invalid linker archive length"));
        }
        file.set_position(
            u64::try_from(next).map_err(|_| invalid("Invalid linker archive offset"))?,
        );
        if relative == "response.txt" || relative == "version.txt" {
            continue;
        }
        inputs::reject_lto(bytes)?;
        result.push(Input {
            path: format!("/{relative}"),
            sha256: format!("{:x}", Sha256::digest(bytes)),
        });
    }
    if result.is_empty()
        || !names.contains("reproduce/response.txt")
        || !names.contains("reproduce/version.txt")
    {
        return Err(invalid("Linker reproduction archive is incomplete"));
    }
    let remaining =
        usize::try_from(file.position()).map_err(|_| invalid("Invalid linker archive offset"))?;
    if archive[remaining..].iter().any(|byte| *byte != 0) {
        return Err(invalid("Invalid linker archive trailing data"));
    }
    Ok((result, archive_sha256))
}
