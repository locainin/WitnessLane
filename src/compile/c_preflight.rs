// Checks bounded compiler dependencies for the C semantic preflight

use std::collections::{BTreeSet, HashMap};
use std::fs::{self, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

const MAX_DEPENDENCIES: usize = 2048;
const MAX_HEADER_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_COMPILER_BYTES: u64 = 512 * 1024 * 1024;
pub const MAX_ADAPTED_BYTES: u64 = 2 * 1024 * 1024;

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid C compiler dependency receipt",
    )
}

pub fn canonical_baseline_ir(ir: &str, source: &str) -> io::Result<String> {
    let mut escaped = String::new();
    for byte in source.bytes() {
        if (0x20..=0x7e).contains(&byte) && byte != b'\\' && byte != b'"' {
            escaped.push(char::from(byte));
        } else {
            use std::fmt::Write;
            write!(escaped, "\\{byte:02X}").map_err(io::Error::other)?;
        }
    }
    let expected = format!("source_filename = \"{escaped}\"");
    let expected_module = format!("; ModuleID = '{source}'");
    let mut output = String::with_capacity(ir.len());
    let mut found = false;
    let mut found_module = false;
    for line in ir.split_inclusive('\n') {
        let content = line.strip_suffix('\n').unwrap_or(line);
        if content.starts_with("; ModuleID = ") {
            if found_module || content != expected_module {
                return Err(invalid());
            }
            found_module = true;
            output.push_str("; ModuleID = '$WORK/source.c'");
            if line.ends_with('\n') {
                output.push('\n');
            }
        } else if content.starts_with("source_filename = ") {
            if found || content != expected {
                return Err(invalid());
            }
            found = true;
            output.push_str("source_filename = \"$WORK/source.c\"");
            if line.ends_with('\n') {
                output.push('\n');
            }
        } else {
            output.push_str(line);
        }
    }
    if !found || !found_module {
        return Err(invalid());
    }
    Ok(output)
}

fn absolute(cwd: &Path, path: &str) -> io::Result<PathBuf> {
    // Preserve parent components because an earlier component may be a symlink
    let result = cwd.join(path);
    if !result.is_absolute() || result.to_str().is_none() {
        return Err(invalid());
    }
    Ok(result)
}

pub fn parse_dependencies(bytes: &[u8], cwd: &Path, source: &Path) -> io::Result<Vec<PathBuf>> {
    if bytes.len() > 1024 * 1024 || !cwd.is_absolute() || !source.is_absolute() {
        return Err(invalid());
    }
    let input = bytes
        .strip_prefix(b"wl-dependencies:")
        .ok_or_else(invalid)?;
    let mut names = Vec::<String>::new();
    let mut name = Vec::new();
    let mut position = 0;
    let mut ended = false;
    while position < input.len() {
        let byte = input[position];
        position += 1;
        match byte {
            b'\\' => {
                let next = *input.get(position).ok_or_else(invalid)?;
                position += 1;
                match next {
                    b'\n' => {}
                    b' ' | b'#' | b'\\' | b':' => name.push(next),
                    _ => return Err(invalid()),
                }
            }
            b'$' => {
                if input.get(position) != Some(&b'$') {
                    return Err(invalid());
                }
                position += 1;
                name.push(b'$');
            }
            b' ' | b'\t' | b'\n' => {
                if !name.is_empty() {
                    names
                        .push(String::from_utf8(std::mem::take(&mut name)).map_err(|_| invalid())?);
                }
                if byte == b'\n' {
                    ended = true;
                    break;
                }
            }
            0 | b'\r' | b'#' | b':' => return Err(invalid()),
            _ => name.push(byte),
        }
    }
    if !ended
        || input[position..]
            .iter()
            .any(|byte| !matches!(byte, b' ' | b'\t' | b'\n'))
        || names.len() > MAX_DEPENDENCIES
    {
        return Err(invalid());
    }
    let source = absolute(cwd, source.to_str().ok_or_else(invalid)?)?;
    let mut paths = BTreeSet::new();
    let mut found_source = false;
    for name in names {
        let path = absolute(cwd, &name)?;
        if !paths.insert(path.clone()) {
            return Err(invalid());
        }
        found_source |= path == source;
    }
    if !found_source {
        return Err(invalid());
    }
    paths.remove(&source);
    Ok(paths.into_iter().collect())
}

pub fn file_digest(path: &Path, limit: u64) -> io::Result<(String, u64)> {
    let mut buffer = [0_u8; 16_384];
    let (_, digest, total) = resolved_digest(path, limit, &mut buffer)?;
    Ok((digest, total))
}

fn resolved_digest(
    path: &Path,
    limit: u64,
    buffer: &mut [u8],
) -> io::Result<(PathBuf, String, u64)> {
    let resolved = fs::canonicalize(path)?;
    // A replaced dependency may be a FIFO rather than the file Clang read
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NONBLOCK)
        .open(path)?;
    let before = file.metadata()?;
    if !before.is_file() || before.len() > limit {
        return Err(invalid());
    }
    let mut digest = Sha256::new();
    let mut total = 0_u64;
    loop {
        let count = file.read(buffer)?;
        if count == 0 {
            break;
        }
        let count_bytes = u64::try_from(count).map_err(|_| invalid())?;
        total = total.checked_add(count_bytes).ok_or_else(invalid)?;
        if total > limit {
            return Err(invalid());
        }
        digest.update(&buffer[..count]);
    }
    let after = file.metadata()?;
    let current = fs::metadata(path)?;
    let identity = |metadata: &fs::Metadata| {
        (
            metadata.dev(),
            metadata.ino(),
            metadata.len(),
            metadata.mtime(),
            metadata.mtime_nsec(),
            metadata.ctime(),
            metadata.ctime_nsec(),
        )
    };
    if identity(&before) != identity(&after)
        || identity(&before) != identity(&current)
        || identity(&before) != identity(&fs::metadata(&resolved)?)
        || resolved != fs::canonicalize(path)?
        || total != before.len()
    {
        return Err(invalid());
    }
    Ok((resolved, format!("{:x}", digest.finalize()), total))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Dependency {
    class: &'static str,
    logical_path: String,
    content_sha256: String,
    #[serde(skip)]
    path: PathBuf,
}

pub type DependencyDigestCache = HashMap<PathBuf, (PathBuf, String, u64)>;

fn dependency_entries_with_cache(
    paths: &[PathBuf],
    work: &Path,
    toolchain: &Path,
    allow_external: bool,
    mut cache: Option<&mut DependencyDigestCache>,
) -> io::Result<Vec<Dependency>> {
    if paths.len() > MAX_DEPENDENCIES {
        return Err(invalid());
    }
    let mut total = 0_u64;
    let mut entries = Vec::with_capacity(paths.len());
    let mut buffer = vec![0_u8; 65_536];
    for path in paths {
        if !path.is_absolute() {
            return Err(invalid());
        }
        let (resolved, digest, bytes) =
            if let Some(cached) = cache.as_deref().and_then(|map| map.get(path)).cloned() {
                cached
            } else {
                let entry = resolved_digest(path, MAX_HEADER_BYTES, &mut buffer)?;
                if let Some(map) = cache.as_deref_mut() {
                    map.insert(path.clone(), entry.clone());
                }
                entry
            };
        let (class, logical) = if let Ok(relative) = resolved.strip_prefix(work) {
            ("work", relative)
        } else if let Ok(relative) = resolved.strip_prefix("/usr/include") {
            ("sysroot", relative)
        } else if let Ok(relative) = resolved.strip_prefix(toolchain) {
            ("toolchain", relative)
        } else if allow_external {
            ("external", resolved.as_path())
        } else {
            return Err(invalid());
        };
        let name = logical.to_str().ok_or_else(invalid)?;
        total += bytes;
        if total > MAX_TOTAL_BYTES {
            return Err(invalid());
        }
        entries.push(Dependency {
            class,
            logical_path: name.to_owned(),
            content_sha256: digest,
            path: path.clone(),
        });
    }
    entries.sort_unstable_by(|left, right| {
        (
            left.class.as_bytes(),
            left.logical_path.as_bytes(),
            left.content_sha256.as_bytes(),
        )
            .cmp(&(
                right.class.as_bytes(),
                right.logical_path.as_bytes(),
                right.content_sha256.as_bytes(),
            ))
    });
    // Canonical aliases pointing to the exact same file bytes are benign; conflicting contents are not
    entries.dedup_by(|right, left| {
        left.class == right.class
            && left.logical_path == right.logical_path
            && left.content_sha256 == right.content_sha256
    });
    if entries
        .windows(2)
        .any(|pair| pair[0].class == pair[1].class && pair[0].logical_path == pair[1].logical_path)
    {
        return Err(invalid());
    }
    Ok(entries)
}

pub fn dependency_digest(paths: &[PathBuf], work: &Path, toolchain: &Path) -> io::Result<String> {
    dependency_digest_cached(paths, work, toolchain, None)
}

pub fn dependency_digest_cached(
    paths: &[PathBuf],
    work: &Path,
    toolchain: &Path,
    cache: Option<&mut DependencyDigestCache>,
) -> io::Result<String> {
    let bytes = serde_json::to_vec(&dependency_entries_with_cache(
        paths, work, toolchain, true, cache,
    )?)?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

// External paths remain usable for capture but cannot enter a path-free bundle
#[derive(PartialEq, Eq)]
pub struct DependencyArtifacts {
    pub descriptor: Vec<u8>,
    pub files: Vec<(PathBuf, String)>,
}

pub fn dependency_summary(
    paths: &[PathBuf],
    work: &Path,
    toolchain: &Path,
) -> io::Result<(String, Option<DependencyArtifacts>)> {
    let entries = dependency_entries_with_cache(paths, work, toolchain, true, None)?;
    let has_external = entries.iter().any(|entry| entry.class == "external");
    let descriptor = serde_json::to_vec(&entries)?;
    let digest = format!("{:x}", Sha256::digest(&descriptor));
    let artifacts = (!has_external).then(|| DependencyArtifacts {
        descriptor,
        files: entries
            .into_iter()
            .map(|entry| (entry.path, entry.content_sha256))
            .collect(),
    });
    Ok((digest, artifacts))
}

pub fn dependency_artifacts(
    paths: &[PathBuf],
    work: &Path,
    toolchain: &Path,
) -> io::Result<DependencyArtifacts> {
    dependency_artifacts_cached(paths, work, toolchain, None)
}

pub fn dependency_artifacts_cached(
    paths: &[PathBuf],
    work: &Path,
    toolchain: &Path,
    cache: Option<&mut DependencyDigestCache>,
) -> io::Result<DependencyArtifacts> {
    let entries = dependency_entries_with_cache(paths, work, toolchain, false, cache)?;
    let bytes = serde_json::to_vec(&entries)?;
    let files = entries
        .into_iter()
        .map(|entry| (entry.path, entry.content_sha256))
        .collect();
    Ok(DependencyArtifacts {
        descriptor: bytes,
        files,
    })
}

pub fn verify_adapted_inputs(
    source: &Path,
    source_sha256: &str,
    dependencies: &[PathBuf],
    expected: &DependencyArtifacts,
    work: &Path,
    toolchain: &Path,
) -> io::Result<()> {
    verify_adapted_inputs_cached(
        source,
        source_sha256,
        dependencies,
        expected,
        work,
        toolchain,
        None,
    )
}

pub fn verify_adapted_inputs_cached(
    source: &Path,
    source_sha256: &str,
    dependencies: &[PathBuf],
    expected: &DependencyArtifacts,
    work: &Path,
    toolchain: &Path,
    cache: Option<&mut DependencyDigestCache>,
) -> io::Result<()> {
    if file_digest(source, MAX_ADAPTED_BYTES)?.0 != source_sha256
        || dependency_artifacts_cached(dependencies, work, toolchain, cache)? != *expected
    {
        return Err(io::Error::other("Adapted C comparison inputs changed"));
    }
    Ok(())
}
