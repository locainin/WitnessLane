// Reads source documents submitted to the local CLI
// Applies the document size bound before parsing
// Requires UTF-8 text for source analysis

use std::io;
use std::path::Path;

// Match the existing canonicalizer's input limit
pub const MAX_DOCUMENT_BYTES: u64 = 65_536;

/// Reads a bounded UTF-8 source document
///
/// # Errors
///
/// Returns an error if the file cannot be read, exceeds the limit, or is not UTF-8
pub fn read_document(path: &Path) -> io::Result<String> {
    let bytes = crate::private::read_bounded_regular(path, MAX_DOCUMENT_BYTES)?;
    String::from_utf8(bytes).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}
