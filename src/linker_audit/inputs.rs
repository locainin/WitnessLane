// Reads files with a stable identity and rejects LLVM bitcode inputs

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

use sha2::{Digest, Sha256};

use super::invalid;

#[path = "elf.rs"]
mod elf;

fn open(path: &Path, limit: u64, nofollow: bool) -> io::Result<(File, fs::Metadata)> {
    let flags = nix::libc::O_NONBLOCK | if nofollow { nix::libc::O_NOFOLLOW } else { 0 };
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(flags)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err(invalid("Linker input is not a bounded regular file"));
    }
    Ok((file, metadata))
}

fn same(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    (
        a.dev(),
        a.ino(),
        a.len(),
        a.mtime(),
        a.mtime_nsec(),
        a.ctime(),
        a.ctime_nsec(),
    ) == (
        b.dev(),
        b.ino(),
        b.len(),
        b.mtime(),
        b.mtime_nsec(),
        b.ctime(),
        b.ctime_nsec(),
    )
}

fn finish(
    file: &File,
    path: &Path,
    before: &fs::Metadata,
    total: u64,
    nofollow: bool,
) -> io::Result<()> {
    let current = if nofollow {
        fs::symlink_metadata(path)?
    } else {
        fs::metadata(path)?
    };
    if total != before.len()
        || !current.is_file()
        || !same(before, &file.metadata()?)
        || !same(before, &current)
    {
        return Err(invalid("Linker input changed while it was read"));
    }
    Ok(())
}

pub fn read_stable(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let (mut file, before) = open(path, limit, true)?;
    let mut bytes = Vec::with_capacity(usize::try_from(before.len().min(limit)).unwrap_or(0));
    file.by_ref()
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)?;
    let total = u64::try_from(bytes.len()).map_err(|_| invalid("Linker input is too large"))?;
    finish(&file, path, &before, total, true)?;
    Ok(bytes)
}

fn digest(path: &Path, limit: u64, nofollow: bool) -> io::Result<String> {
    let (mut file, before) = open(path, limit, nofollow)?;
    let mut hash = Sha256::new();
    let total = io::copy(&mut file.by_ref().take(limit.saturating_add(1)), &mut hash)?;
    finish(&file, path, &before, total, nofollow)?;
    Ok(format!("{:x}", hash.finalize()))
}

pub fn digest_stable(path: &Path, limit: u64) -> io::Result<String> {
    digest(path, limit, false)
}

pub fn digest_output(path: &Path, limit: u64) -> io::Result<String> {
    digest(path, limit, true)
}

pub fn pinned_linker(path: &Path, limit: u64) -> io::Result<(File, String, fs::Metadata)> {
    let (mut file, before) = open(path, limit, false)?;
    let mut magic = [0_u8; 4];
    if before.mode() & 0o111 == 0 || file.read_exact(&mut magic).is_err() || &magic != b"\x7fELF" {
        return Err(invalid("Selected linker is not an ELF executable"));
    }
    let mut hash = Sha256::new();
    hash.update(magic);
    let copied = io::copy(&mut file.by_ref().take(limit.saturating_sub(3)), &mut hash)?;
    let total = copied
        .checked_add(4)
        .ok_or_else(|| invalid("Linker input is too large"))?;
    finish(&file, path, &before, total, false)?;
    Ok((file, format!("{:x}", hash.finalize()), before))
}

pub fn verify_identity(file: &File, path: &Path, before: &fs::Metadata) -> io::Result<()> {
    if !same(before, &file.metadata()?) || !same(before, &fs::metadata(path)?) {
        return Err(invalid("The selected linker changed during the link"));
    }
    Ok(())
}

fn bitcode(bytes: &[u8]) -> bool {
    bytes.starts_with(b"BC\xc0\xde") || bytes.starts_with(b"\xde\xc0\x17\x0b")
}

pub fn reject_lto(bytes: &[u8]) -> io::Result<()> {
    if bitcode(bytes) || bytes.starts_with(b"!<thin>\n") {
        return Err(invalid(
            "Link-time optimization or thin archives are unsupported",
        ));
    }
    if !bytes.starts_with(b"!<arch>\n") {
        return elf::reject_lto(bytes);
    }
    let mut offset = 8_usize;
    while offset < bytes.len() {
        let header = bytes
            .get(offset..offset + 60)
            .ok_or_else(|| invalid("Malformed linker archive"))?;
        if &header[58..60] != b"`\n" {
            return Err(invalid("Malformed linker archive"));
        }
        let length = std::str::from_utf8(&header[48..58])
            .map_err(|_| invalid("Malformed linker archive"))?
            .trim()
            .parse::<usize>()
            .map_err(|_| invalid("Malformed linker archive"))?;
        let begin = offset + 60;
        let end = begin
            .checked_add(length)
            .ok_or_else(|| invalid("Malformed linker archive"))?;
        let member = bytes
            .get(begin..end)
            .ok_or_else(|| invalid("Malformed linker archive"))?;
        // BSD archive names are stored before the member bytes
        let name = std::str::from_utf8(&header[..16])
            .map_err(|_| invalid("Malformed linker archive"))?
            .trim();
        let contents = if let Some(length) = name.strip_prefix("#1/") {
            let length = length
                .parse::<usize>()
                .map_err(|_| invalid("Malformed linker archive"))?;
            member
                .get(length..)
                .ok_or_else(|| invalid("Malformed linker archive"))?
        } else {
            member
        };
        if bitcode(contents) {
            return Err(invalid("Link-time optimization is unsupported"));
        }
        elf::reject_lto(contents)?;
        offset = end
            .checked_add(length % 2)
            .ok_or_else(|| invalid("Malformed linker archive"))?;
    }
    if offset != bytes.len() {
        return Err(invalid("Malformed linker archive"));
    }
    Ok(())
}
