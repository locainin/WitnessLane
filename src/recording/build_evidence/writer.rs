// Writes bounded content-addressed build evidence blobs and verified index files

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::directory::{
    EvidenceFiles, FileState, OwnedDirectory, create_file, digest_name, file_state, invalid,
    open_directory, private_directory,
};
use super::publication::StagedBuildEvidence;

pub const MAX_BUILD_EVIDENCE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ENTRY_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ENTRIES: usize = 4096;
const MAX_INDEX_BYTES: usize = 1024 * 1024;
const CHUNK_BYTES: usize = 16 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildEvidenceInfo {
    pub(crate) run_id: String,
    pub(crate) bytes: u64,
    pub(crate) entries: usize,
    pub(crate) truncated: bool,
    pub(crate) manifest: String,
    pub(crate) sha256: String,
}

#[derive(Serialize)]
struct Entry {
    name: String,
    offset: u64,
    size: u64,
}

#[derive(Serialize)]
struct Index<'a> {
    version: u8,
    #[serde(flatten)]
    info: &'a BuildEvidenceInfo,
    blobs: &'a [Entry],
}

struct ActiveWriter {
    // The temporary directory must be dropped while the root handle is open
    directory: OwnedDirectory,
    root: File,
    root_path: PathBuf,
    directory_handle: File,
    blobs: File,
    run_id: String,
    limit: u64,
    entries: Vec<Entry>,
    seen: HashSet<String>,
    bytes: u64,
    sha256: Sha256,
}

enum WriterState {
    Active(Box<ActiveWriter>),
    Failed,
}

pub struct BuildEvidenceWriter {
    state: WriterState,
}

fn read_chunk(reader: &mut impl Read, buffer: &mut [u8]) -> io::Result<usize> {
    loop {
        match reader.read(buffer) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            result => return result,
        }
    }
}

fn chunk_size(remaining: u64) -> usize {
    // Keep each read within the buffer even on a narrower platform
    usize::try_from(remaining)
        .unwrap_or(usize::MAX)
        .min(CHUNK_BYTES)
}

fn verify_entry(file: &mut File, entry: &Entry, all: &mut Sha256) -> io::Result<()> {
    let mut digest = Sha256::new();
    let mut remaining = entry.size;
    let mut buffer = [0_u8; CHUNK_BYTES];
    while remaining > 0 {
        let count = chunk_size(remaining);
        file.read_exact(&mut buffer[..count])?;
        digest.update(&buffer[..count]);
        all.update(&buffer[..count]);
        remaining -= count as u64;
    }
    if format!("{:x}", digest.finalize()) != entry.name[6..] {
        return Err(invalid("Retained build evidence digest differs"));
    }
    Ok(())
}

fn verify_blobs(
    file: &mut File,
    directory: &Path,
    entries: &[Entry],
    bytes: u64,
    expected: &str,
) -> io::Result<(String, FileState)> {
    file.sync_all()?;
    let before = file_state(file, directory, "blobs")?;
    if before.size != bytes {
        return Err(invalid("Build evidence length changed"));
    }
    // Re-read retained bytes so the result describes the file on disk
    file.seek(SeekFrom::Start(0))?;
    let mut all = Sha256::new();
    for entry in entries {
        // Empty entries still have a content address to check
        verify_entry(file, entry, &mut all)?;
    }
    let actual = format!("{:x}", all.finalize());
    if actual != expected || before != file_state(file, directory, "blobs")? {
        return Err(invalid("Retained build evidence changed"));
    }
    Ok((actual, before))
}

fn write_index(
    directory_handle: &File,
    directory: &Path,
    info: &BuildEvidenceInfo,
    entries: &[Entry],
) -> io::Result<(File, FileState)> {
    let index = serde_json::to_vec(&Index {
        version: 1,
        info,
        blobs: entries,
    })?;
    if index.len() > MAX_INDEX_BYTES {
        return Err(invalid("Build evidence index exceeds its limit"));
    }
    // The index is retained only after its bytes have reached storage
    let mut file = create_file(directory_handle, "index.json")?;
    file.write_all(&index)?;
    file.sync_all()?;
    let state = file_state(&file, directory, "index.json")?;
    file.seek(SeekFrom::Start(0))?;
    let mut retained = Vec::with_capacity(index.len());
    (&mut file)
        .take(MAX_INDEX_BYTES as u64 + 1)
        .read_to_end(&mut retained)?;
    if retained != index || state != file_state(&file, directory, "index.json")? {
        return Err(invalid("Retained build evidence index changed"));
    }
    directory_handle.sync_all()?;
    Ok((file, state))
}

impl BuildEvidenceWriter {
    pub(crate) fn create(root: &Path, run_id: &str, limit: u64) -> io::Result<Self> {
        let parsed = uuid::Uuid::parse_str(run_id).map_err(|_| invalid("Invalid run identity"))?;
        if parsed.get_version_num() != 4
            || parsed.get_variant() != uuid::Variant::RFC4122
            || parsed.to_string() != run_id
            || limit == 0
            || limit > MAX_BUILD_EVIDENCE_BYTES
        {
            return Err(invalid("Invalid build evidence allocation"));
        }
        let root_handle = open_directory(root)?;
        private_directory(&root_handle, root)?;
        // Keep all staging operations anchored to the validated directory handle
        let anchored = PathBuf::from(format!("/proc/self/fd/{}", root_handle.as_raw_fd()));
        let directory = tempfile::Builder::new()
            .prefix(".witness-build-evidence-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in(anchored)?;
        let directory_handle = open_directory(directory.path())?;
        directory_handle.set_permissions(fs::Permissions::from_mode(0o700))?;
        private_directory(&directory_handle, directory.path())?;
        let directory = OwnedDirectory::new(directory, &directory_handle)?;
        let blobs = create_file(&directory_handle, "blobs")?;
        Ok(Self {
            state: WriterState::Active(Box::new(ActiveWriter {
                directory,
                root: root_handle,
                root_path: root.to_owned(),
                directory_handle,
                blobs,
                run_id: run_id.to_owned(),
                limit,
                entries: Vec::new(),
                seen: HashSet::new(),
                bytes: 0,
                sha256: Sha256::new(),
            })),
        })
    }

    pub(crate) fn add(&mut self, name: &str, size: u64, source: &mut impl Read) -> io::Result<()> {
        let WriterState::Active(active) = &mut self.state else {
            return Err(invalid("Build evidence is unavailable"));
        };
        let result = active.add_entry(name, size, source);
        if result.is_err() {
            // Remove the unfinished directory while keeping the root handle open
            if let WriterState::Active(active) =
                std::mem::replace(&mut self.state, WriterState::Failed)
            {
                let _ = active.directory.close();
            }
        }
        result
    }

    pub(crate) fn finish(
        self,
        entries: usize,
        bytes: u64,
        manifest: &str,
    ) -> io::Result<StagedBuildEvidence> {
        let WriterState::Active(mut active) = self.state else {
            return Err(invalid("Invalid build evidence ending"));
        };
        // A manifest must be one of the completed content-addressed entries
        if entries == 0
            || entries != active.entries.len()
            || bytes != active.bytes
            || !digest_name(manifest)
            || !active.seen.contains(&format!("blobs/{manifest}"))
        {
            return Err(invalid("Invalid build evidence ending"));
        }
        private_directory(&active.root, &active.root_path)?;
        private_directory(&active.directory_handle, active.directory.path())?;
        let (actual, before) = verify_blobs(
            &mut active.blobs,
            active.directory.path(),
            &active.entries,
            bytes,
            &format!("{:x}", active.sha256.finalize()),
        )?;
        let info = BuildEvidenceInfo {
            run_id: active.run_id,
            bytes,
            entries,
            truncated: false,
            manifest: manifest.to_owned(),
            sha256: actual,
        };
        let (index_file, index_state) = write_index(
            &active.directory_handle,
            active.directory.path(),
            &info,
            &active.entries,
        )?;
        Ok(StagedBuildEvidence::new(
            active.directory,
            EvidenceFiles {
                root: active.root,
                root_path: active.root_path,
                directory: active.directory_handle,
                blobs: active.blobs,
                index: index_file,
                blobs_state: before,
                index_state,
            },
            info,
        ))
    }
}

impl ActiveWriter {
    fn add_entry(&mut self, name: &str, size: u64, source: &mut impl Read) -> io::Result<()> {
        let Some(digest) = name.strip_prefix("blobs/") else {
            return Err(invalid("Invalid build evidence name"));
        };
        if !digest_name(digest)
            || size > MAX_ENTRY_BYTES
            || self.entries.len() >= MAX_ENTRIES
            || self.seen.contains(name)
            || size > self.limit - self.bytes
        {
            return Err(invalid("Invalid build evidence entry"));
        }
        let mut entry_sha256 = Sha256::new();
        let mut remaining = size;
        let mut buffer = [0_u8; CHUNK_BYTES];
        while remaining > 0 {
            let capacity = chunk_size(remaining);
            let count = read_chunk(source, &mut buffer[..capacity])?;
            if count == 0 {
                return Err(invalid("Build evidence entry is incomplete"));
            }
            self.blobs.write_all(&buffer[..count])?;
            self.sha256.update(&buffer[..count]);
            entry_sha256.update(&buffer[..count]);
            remaining -= count as u64;
        }
        // An extra byte means the declared stream length was not exact
        if read_chunk(source, &mut buffer[..1])? != 0
            || format!("{:x}", entry_sha256.finalize()) != digest
        {
            return Err(invalid("Build evidence entry bytes differ"));
        }
        self.entries.push(Entry {
            name: name.to_owned(),
            offset: self.bytes,
            size,
        });
        self.seen.insert(name.to_owned());
        self.bytes += size;
        Ok(())
    }
}
