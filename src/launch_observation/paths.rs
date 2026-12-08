// Retain lexical path components as diagnostics for the observed launch

use std::collections::{BTreeMap, btree_map::Entry};
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;

use super::ExpectedObject;

#[derive(Debug, Eq, PartialEq)]
pub struct PathComponent {
    pub path: PathBuf,
    pub device: u64,
    pub inode: u64,
    pub mode: u32,
}

pub(super) fn components(objects: &[ExpectedObject]) -> io::Result<Vec<PathComponent>> {
    let mut components = BTreeMap::new();
    for item in objects {
        for (depth, path) in item.path.ancestors().enumerate() {
            if depth >= 256 || components.len() >= 4096 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "too many path components",
                ));
            }
            if let Entry::Vacant(entry) = components.entry(path.to_owned()) {
                let metadata = std::fs::symlink_metadata(path)?;
                entry.insert(PathComponent {
                    path: path.to_owned(),
                    device: metadata.dev(),
                    inode: metadata.ino(),
                    mode: metadata.mode(),
                });
            }
        }
    }
    Ok(components.into_values().collect())
}
