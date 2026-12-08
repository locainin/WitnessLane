// Reads the pinned Rust archive format without following paths or loading whole archives
// Hashes archive and object bytes together so both identities describe the same read

use std::fs::File;
use std::io::{self, Read};

use sha2::{Digest, Sha256};

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn read_exact(
    file: &mut File,
    bytes: &mut [u8],
    remaining: &mut u64,
    archive_hash: &mut Sha256,
) -> io::Result<()> {
    *remaining = remaining
        .checked_sub(bytes.len() as u64)
        .ok_or_else(|| invalid("observer sysroot exceeds its archive bound"))?;
    file.read_exact(bytes)?;
    archive_hash.update(bytes);
    Ok(())
}

fn body(
    file: &mut File,
    mut size: u64,
    remaining: &mut u64,
    archive_hash: &mut Sha256,
    mut object_hash: Option<&mut Sha256>,
) -> io::Result<()> {
    let mut buffer = vec![0_u8; 65_536];
    while size != 0 {
        let count = usize::try_from(size.min(buffer.len() as u64)).expect("bounded by buffer");
        read_exact(file, &mut buffer[..count], remaining, archive_hash)?;
        if let Some(hash) = object_hash.as_deref_mut() {
            hash.update(&buffer[..count]);
        }
        size -= count as u64;
    }
    Ok(())
}

pub fn digest_archive(
    mut file: File,
    member: &str,
    remaining: &mut u64,
) -> io::Result<(String, String)> {
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > *remaining {
        return Err(invalid("observer sysroot exceeds its archive bound"));
    }
    let mut archive_hash = Sha256::new();
    let mut object_hash = Sha256::new();
    let mut magic = [0_u8; 8];
    read_exact(&mut file, &mut magic, remaining, &mut archive_hash)?;
    if &magic != b"!<arch>\n" {
        return Err(invalid("observer sysroot archive has an invalid header"));
    }
    for expected in ["/", "//", "lib.rmeta/", "lib.rmeta-link/", "/0"] {
        let mut header = [0_u8; 60];
        read_exact(&mut file, &mut header, remaining, &mut archive_hash)?;
        let name = std::str::from_utf8(&header[..16])
            .map_err(|_| invalid("invalid archive member name"))?;
        let size = std::str::from_utf8(&header[48..58])
            .map_err(|_| invalid("invalid archive member size"))?
            .trim();
        if size.is_empty() || !size.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(invalid("invalid archive member size"));
        }
        let size = size
            .parse::<u64>()
            .map_err(|_| invalid("invalid archive member size"))?;
        if name.trim_end() != expected || &header[58..] != b"`\n" {
            return Err(invalid(
                "observer sysroot archive members differ from the pinned format",
            ));
        }
        if expected == "//" {
            // The frozen profile has one long object name and no other long names
            let expected_name = format!("{member}/\n");
            if size != expected_name.len() as u64 {
                return Err(invalid("observer sysroot archive object identity changed"));
            }
            let mut actual_name = vec![0_u8; expected_name.len()];
            read_exact(&mut file, &mut actual_name, remaining, &mut archive_hash)?;
            if actual_name != expected_name.as_bytes() {
                return Err(invalid("observer sysroot archive object identity changed"));
            }
        } else {
            body(
                &mut file,
                size,
                remaining,
                &mut archive_hash,
                (expected == "/0").then_some(&mut object_hash),
            )?;
        }
        if !size.is_multiple_of(2) {
            let mut padding = [0_u8; 1];
            read_exact(&mut file, &mut padding, remaining, &mut archive_hash)?;
            if padding[0] != b'\n' {
                return Err(invalid("observer sysroot archive has invalid padding"));
            }
        }
    }
    let mut extra = [0_u8; 1];
    if file.read(&mut extra)? != 0 {
        *remaining = remaining
            .checked_sub(1)
            .ok_or_else(|| invalid("observer sysroot exceeds its archive bound"))?;
        return Err(invalid("observer sysroot archive has an unexpected member"));
    }
    Ok((
        format!("{:x}", archive_hash.finalize()),
        format!("{:x}", object_hash.finalize()),
    ))
}
