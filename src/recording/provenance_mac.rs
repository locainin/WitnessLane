// Signs and verifies locally supervised recordings with a per-install HMAC-SHA256 key
// Keeps trace.json bytes untouched while proving local producer authenticity on re-open

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

const KEY_BYTES: usize = 32;
const BLOCK_BYTES: usize = 64;
const MAC_HEX_BYTES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProvenanceMacStatus {
    Verified,
    Missing,
    Invalid,
}

fn mac_path(recording: &Path) -> PathBuf {
    let mut os = recording.as_os_str().to_os_string();
    os.push(".provenance.mac");
    PathBuf::from(os)
}

fn key_path() -> io::Result<PathBuf> {
    Ok(crate::private::xdg_dir("XDG_STATE_HOME", ".local/state")?
        .join("witnesslane/provenance.key"))
}

fn load_or_create_key() -> io::Result<[u8; KEY_BYTES]> {
    let path = key_path()?;
    if let Ok(bytes) = crate::private::read_bounded_regular(&path, KEY_BYTES as u64)
        && bytes.len() == KEY_BYTES
    {
        let mut key = [0u8; KEY_BYTES];
        key.copy_from_slice(&bytes);
        return Ok(key);
    }
    if let Some(parent) = path.parent() {
        crate::private::create_private_directory(parent)?;
    }
    let mut key = [0u8; KEY_BYTES];
    let first = uuid::Uuid::new_v4();
    let second = uuid::Uuid::new_v4();
    key[..16].copy_from_slice(first.as_bytes());
    key[16..].copy_from_slice(second.as_bytes());
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
    {
        Ok(mut file) => {
            file.write_all(&key)?;
            file.sync_all()?;
            Ok(key)
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            let bytes = crate::private::read_bounded_regular(&path, KEY_BYTES as u64)?;
            if bytes.len() != KEY_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Provenance key has unexpected length",
                ));
            }
            let mut existing = [0u8; KEY_BYTES];
            existing.copy_from_slice(&bytes);
            Ok(existing)
        }
        Err(error) => Err(error),
    }
}

fn load_existing_key() -> Option<[u8; KEY_BYTES]> {
    let path = key_path().ok()?;
    let bytes = crate::private::read_bounded_regular(&path, KEY_BYTES as u64).ok()?;
    if bytes.len() != KEY_BYTES {
        return None;
    }
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&bytes);
    Some(key)
}

fn hmac_sha256_hex(key: &[u8; KEY_BYTES], data: &[u8]) -> String {
    let mut ipad = [0x36_u8; BLOCK_BYTES];
    let mut opad = [0x5c_u8; BLOCK_BYTES];
    for (index, byte) in key.iter().enumerate() {
        ipad[index] ^= byte;
        opad[index] ^= byte;
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_digest = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    format!("{:x}", outer.finalize())
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// Persists a sibling HMAC-SHA256 sidecar proving this local installation produced `recording`
///
/// # Errors
///
/// Returns an error if the local key cannot be read/created or the sidecar cannot be written
pub fn sign_recording(recording: &Path, bytes: &[u8]) -> io::Result<()> {
    let key = load_or_create_key()?;
    let mac = hmac_sha256_hex(&key, bytes);
    let path = mac_path(recording);
    let _ = fs::remove_file(&path);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    file.write_all(mac.as_bytes())?;
    file.sync_all()
}

/// Checks whether `recording` has a valid sibling HMAC-SHA256 produced by this installation
#[must_use]
pub fn verify_recording(recording: &Path, bytes: &[u8]) -> ProvenanceMacStatus {
    let path = mac_path(recording);
    let mac_bytes = match crate::private::read_bounded_regular(&path, MAC_HEX_BYTES as u64 + 1) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return ProvenanceMacStatus::Missing;
        }
        Err(_) => return ProvenanceMacStatus::Invalid,
    };
    let trimmed = mac_bytes.trim_ascii();
    if trimmed.len() != MAC_HEX_BYTES {
        return ProvenanceMacStatus::Invalid;
    }
    let Some(key) = load_existing_key() else {
        return ProvenanceMacStatus::Invalid;
    };
    let expected = hmac_sha256_hex(&key, bytes);
    if constant_time_eq(trimmed, expected.as_bytes()) {
        ProvenanceMacStatus::Verified
    } else {
        ProvenanceMacStatus::Invalid
    }
}
