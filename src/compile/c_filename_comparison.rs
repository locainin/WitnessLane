// Compare the adapted unit under two spellings of its authored filename
use std::io;

use sha2::{Digest, Sha256};

use super::c_preflight::canonical_baseline_ir;

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Digests {
    pub original_sha256: String,
    pub logical_sha256: String,
}

pub fn compare(
    flags: &[String],
    source: &str,
    mut compile: impl FnMut(&[String]) -> io::Result<String>,
) -> io::Result<Option<Digests>> {
    let prefix = format!("-fmacro-prefix-map={source}=");
    let matches: Vec<_> = flags
        .iter()
        .enumerate()
        .filter_map(|(index, flag)| flag.starts_with(&prefix).then_some(index))
        .collect();
    let [index] = matches.as_slice() else {
        return Ok(None);
    };
    let mut logical_flags = flags.to_vec();
    logical_flags[*index] = format!("{prefix}source.c");
    let original_ir = canonical_baseline_ir(&compile(flags)?, source)?;
    let logical_ir = canonical_baseline_ir(&compile(&logical_flags)?, source)?;
    Ok(Some(Digests {
        original_sha256: format!("{:x}", Sha256::digest(original_ir.as_bytes())),
        logical_sha256: format!("{:x}", Sha256::digest(logical_ir.as_bytes())),
    }))
}
