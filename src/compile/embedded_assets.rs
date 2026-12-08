// Generates the embedded sources from the shared asset inventory

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::fs;
use std::io;
use std::path::Path;

fn valid_component(component: &str) -> bool {
    !component.is_empty()
        && component != "."
        && component != ".."
        && component
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

pub fn generate(manifest: &Path, output: &Path) -> io::Result<()> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "Invalid embedded asset list");
    let text = fs::read_to_string(manifest)?;
    if text.len() > 1024 * 1024 {
        return Err(invalid());
    }
    let entries = text
        .strip_suffix('\n')
        .filter(|value| !value.is_empty())
        .ok_or_else(invalid)?;
    let mut names = BTreeSet::new();
    let mut generated = String::from("const ASSETS: &[(&str, &str)] = &[\n");
    for line in entries.split('\n') {
        let (name, source) = line.split_once('\t').ok_or_else(invalid)?;
        if !name.split('/').all(valid_component)
            || !source.split('/').all(valid_component)
            || !names.insert(name)
        {
            return Err(invalid());
        }
        // The restricted names keep generated Rust literals and staged paths unambiguous
        writeln!(
            generated,
            "    (\"{name}\", include_str!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/{source}\"))),"
        )
        .expect("Writing to a String cannot fail");
    }
    generated.push_str("];\n");
    fs::write(output, generated)
}
