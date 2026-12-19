// Validates provider receipts before the compiler target is linked

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io;

pub const PROFILE: &str = witnesslane::private::PROCESS_PROVIDER_EFFECTS_JSON;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Provider {
    class: String,
    build_id: String,
    object_sha256: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Callback {
    argument: u8,
    dispatch: String,
    abi: String,
    arguments: Vec<String>,
    returns: String,
    targets: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileCallback {
    argument: u8,
    dispatch: String,
    abi: String,
    arguments: Vec<String>,
    returns: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    #[serde(rename = "name")]
    symbol: String,
    abi: String,
    symbol_version: String,
    effect: String,
    provider: Provider,
    arguments: Vec<String>,
    returns: String,
    callbacks: Vec<ProfileCallback>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    version: u8,
    interpreter: ProfileInterpreter,
    symbols: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProfileInterpreter {
    path: String,
    object_sha256: String,
    build_id: String,
}

impl Profile {
    fn valid(&self) -> bool {
        let hex = |value: &str| {
            value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        };
        self.version == 2
            && self.interpreter.path.starts_with('/')
            && self
                .interpreter
                .path
                .split('/')
                .skip(1)
                .all(|part| !part.is_empty() && part != "." && part != "..")
            && !self.interpreter.path.contains(['\0', '$', ':'])
            && self.interpreter.path.len() <= 4096
            && witnesslane::private::is_sha256_hex(&self.interpreter.object_sha256)
            && (32..=128).contains(&self.interpreter.build_id.len())
            && self.interpreter.build_id.len().is_multiple_of(2)
            && hex(&self.interpreter.build_id)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Obligation {
    version: u8,
    site_id: String,
    language: String,
    source_sha256: String,
    summary_sha256: String,
    inventory_sha256: Value,
    call_kind: String,
    symbol: String,
    abi: String,
    symbol_version: String,
    effect: String,
    provider: Provider,
    arguments: Vec<String>,
    returns: String,
    callbacks: Vec<Callback>,
    function_name: String,
    location_source: Value,
    line: u64,
    column: u64,
}

fn valid_name(name: &str) -> bool {
    let length = name.encode_utf16().count();
    (1..=512).contains(&length)
}

// Check compact strings without changing the order of JSON object fields
fn canonical_json(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index].is_ascii_whitespace() {
            return false;
        }
        if bytes[index] != b'"' {
            index += 1;
            continue;
        }
        let start = index;
        index += 1;
        // Skip escaped quotes before checking the complete string token
        while index < bytes.len() && bytes[index] != b'"' {
            index += if bytes[index] == b'\\' { 2 } else { 1 };
        }
        if index >= bytes.len() {
            return false;
        }
        index += 1;
        let encoded = &text[start..index];
        let Ok(value) = serde_json::from_str::<String>(encoded) else {
            return false;
        };
        if serde_json::to_string(&value).ok().as_deref() != Some(encoded) {
            return false;
        }
    }
    true
}

fn matches_entry(obligation: &Obligation, entry: &Entry) -> bool {
    obligation.symbol == entry.symbol
        && obligation.abi == entry.abi
        && obligation.symbol_version == entry.symbol_version
        && obligation.effect == entry.effect
        && obligation.provider == entry.provider
        && obligation.arguments == entry.arguments
        && obligation.returns == entry.returns
        && obligation.callbacks.len() == entry.callbacks.len()
        && obligation
            .callbacks
            .iter()
            .zip(&entry.callbacks)
            .all(|(actual, expected)| {
                actual.argument == expected.argument
                    && actual.dispatch == expected.dispatch
                    && actual.abi == expected.abi
                    && actual.arguments == expected.arguments
                    && actual.returns == expected.returns
                // Each callback needs a bounded list of distinct target names
                    && !actual.targets.is_empty()
                    && actual.targets.len() <= 4096
                    && actual.targets.iter().all(|target| valid_name(target))
                    && actual.targets.iter().collect::<HashSet<_>>().len() == actual.targets.len()
            })
}

fn matches_unit(
    item: &Obligation,
    profile: &Profile,
    digest: &str,
    source: &str,
    language: &str,
    version: u8,
    index: usize,
) -> bool {
    item.version == version
        && item.site_id == format!("provider-{language}-{index}")
        && item.language == language
        && item.source_sha256 == source
        && item.summary_sha256 == digest
        && item.inventory_sha256.is_null()
        && item.call_kind == "direct"
        && valid_name(&item.function_name)
        && (item.location_source.is_null() || item.location_source == "compiled-unit")
        && item.line <= MAX_SAFE_INTEGER
        && item.column <= MAX_SAFE_INTEGER
        && profile
            .symbols
            .iter()
            .any(|entry| matches_entry(item, entry))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IncompleteSummary {
    reason: String,
    summary_sha256: String,
    version: u8,
}

// Exact byte match against BTreeMap-sorted Value serialization proves compact canonical JSON with no duplicate keys
fn parse_canonical<T: DeserializeOwned>(json: &str) -> Option<(T, Value)> {
    let value: Value = serde_json::from_str(json).ok()?;
    if serde_json::to_vec(&value).ok().as_deref() != Some(json.as_bytes()) {
        return None;
    }
    let parsed = T::deserialize(&value).ok()?;
    Some((parsed, value))
}

fn valid_incomplete(json: &str, digest: &str, version: u8) -> Option<String> {
    let (parsed, _) = parse_canonical::<IncompleteSummary>(json)?;
    if parsed.version != version || parsed.summary_sha256 != digest || !valid_name(&parsed.reason) {
        return None;
    }
    Some(parsed.reason)
}

fn cached_profile() -> &'static (Profile, String) {
    static CACHED: std::sync::OnceLock<(Profile, String)> = std::sync::OnceLock::new();
    CACHED.get_or_init(|| {
        let profile: Profile = serde_json::from_str(PROFILE)
            .expect("embedded process-provider profile must be valid JSON");
        assert!(
            profile.valid(),
            "embedded process-provider profile must satisfy schema invariants"
        );
        let digest = format!("{:x}", Sha256::digest(PROFILE.as_bytes()));
        (profile, digest)
    })
}

// A count covers one C unit and never authenticates its runtime provider
pub fn validate(text: &str, source_sha256: &str) -> io::Result<usize> {
    let invalid = || io::Error::other("Invalid process provider receipt");
    if text.len() > 2_097_152 || !text.ends_with('\n') {
        return Err(invalid());
    }
    // Compare every call against the same embedded assumptions used by the pass
    let (profile, digest) = cached_profile();
    let mut count = 0;
    let mut closed = false;
    let mut complete = false;
    let mut process_profile = false;
    for line in text.split_terminator('\n') {
        // The final receipt must follow every other nonempty line
        if complete && !line.is_empty() {
            return Err(invalid());
        }
        if let Some(json) = line.strip_prefix("WL_PROCESS_PROVIDER_OBLIGATION ") {
            // Provider rows must be contiguous and fit in the recording limit
            if closed || count >= 4096 {
                return Err(invalid());
            }
            if !canonical_json(json) {
                return Err(invalid());
            }
            let item: Obligation = serde_json::from_str(json).map_err(|_| invalid())?;
            count += 1;
            // Bind the receipt to this source and its exact reviewed provider rule
            if !matches_unit(&item, profile, digest, source_sha256, "c", 1, count) {
                return Err(invalid());
            }
            continue;
        }
        if !line.trim().is_empty() {
            closed = true;
        }
        if line.starts_with("WL_PROCESS_BOUNDARY_PROFILE") {
            process_profile = true;
        }
        if line.starts_with("WL_PROCESS_PROVIDER_SUMMARY") {
            let expected = format!(
                "WL_PROCESS_PROVIDER_SUMMARY {{\"version\":1,\"summarySha256\":\"{digest}\",\"obligations\":{count}}}"
            );
            if line != expected || (count > 0 && process_profile) {
                return Err(invalid());
            }
            complete = true;
        } else if let Some(json) = line.strip_prefix("WL_PROCESS_PROVIDER_INCOMPLETE ") {
            if count > 0 || process_profile || valid_incomplete(json, digest, 1).is_none() {
                return Err(invalid());
            }
            complete = true;
        } else if line.starts_with("WL_PROCESS_PROVIDER_") {
            return Err(invalid());
        }
    }
    if !complete {
        return Err(invalid());
    }
    Ok(count)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MixedSummary {
    version: u8,
    summary_sha256: String,
    obligations: usize,
    c_obligations: usize,
    rust_obligations: usize,
    c_obligations_sha256: String,
    rust_obligations_sha256: String,
    c_peer_obligations: usize,
    rust_peer_obligations: usize,
    c_peer_obligations_sha256: String,
    rust_peer_obligations_sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PeerObligation {
    version: u8,
    site_id: String,
    from_language: String,
    to_language: String,
    symbol: String,
    abi: String,
    arguments: Vec<String>,
    returns: String,
    from_function: String,
    kind: String,
    instruction_index: u64,
    callback_argument: Option<u8>,
}

enum MixedReceipt {
    Closed(MixedSummary),
    Incomplete(String),
}

struct MixedUnitReceipt {
    count: usize,
    rows_hash: String,
    peer_count: usize,
    peer_rows_hash: String,
    summary: MixedReceipt,
    boundaries: bool,
}

fn validate_peer_obligation(json: &str, language: &str, peer_count: usize) -> bool {
    let Some((item, value)) = parse_canonical::<PeerObligation>(json) else {
        return false;
    };
    !value.get("callbackArgument").is_some_and(Value::is_null)
        && item.version == 1
        && item.site_id == format!("peer-{language}-{peer_count}")
        && item.from_language == language
        && item.to_language == if language == "c" { "rust" } else { "c" }
        && valid_name(&item.symbol)
        && item
            .symbol
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b"_.$".contains(&ch))
        && item.abi == "sysv-amd64"
        && item.arguments.len() <= 255
        && !item
            .arguments
            .iter()
            .any(|role| !["i32", "i64", "pointer"].contains(&role.as_str()))
        && ["void", "i32", "i64", "pointer"].contains(&item.returns.as_str())
        && valid_name(&item.from_function)
        && item.instruction_index <= MAX_SAFE_INTEGER
        && ["direct", "callback"].contains(&item.kind.as_str())
        && (item.kind == "callback") == item.callback_argument.is_some()
}

fn parse_mixed_summary(json: &str, digest: &str, count: usize) -> Option<MixedSummary> {
    let parsed: MixedSummary = serde_json::from_str(json).ok()?;
    let exact = format!(
        "{{\"version\":2,\"summarySha256\":\"{}\",\"obligations\":{},\"cObligations\":{},\"rustObligations\":{},\"cObligationsSha256\":\"{}\",\"rustObligationsSha256\":\"{}\",\"cPeerObligations\":{},\"rustPeerObligations\":{},\"cPeerObligationsSha256\":\"{}\",\"rustPeerObligationsSha256\":\"{}\"}}",
        parsed.summary_sha256,
        parsed.obligations,
        parsed.c_obligations,
        parsed.rust_obligations,
        parsed.c_obligations_sha256,
        parsed.rust_obligations_sha256,
        parsed.c_peer_obligations,
        parsed.rust_peer_obligations,
        parsed.c_peer_obligations_sha256,
        parsed.rust_peer_obligations_sha256
    );
    (parsed.version == 2
        && parsed.summary_sha256 == digest
        && parsed.obligations == count
        && json == exact)
        .then_some(parsed)
}

fn parse_mixed_unit(
    language: &str,
    text: &str,
    source: &str,
    profile: &Profile,
    digest: &str,
) -> io::Result<MixedUnitReceipt> {
    let invalid = || io::Error::other("Invalid mixed process provider receipt");
    if text.len() > 2_097_152 || !text.ends_with('\n') {
        return Err(invalid());
    }
    let mut rows = String::new();
    let mut peer_rows = String::new();
    let mut count = 0;
    let mut peer_count = 0;
    let mut peer_started = false;
    let mut boundaries = false;
    let mut closed = false;
    let mut summary = None;
    for line in text.split_terminator('\n') {
        if summary.is_some() {
            return Err(invalid());
        }
        if let Some(json) = line.strip_prefix("WL_PROCESS_PROVIDER_OBLIGATION ") {
            if closed || peer_started || count >= 4096 {
                return Err(invalid());
            }
            let (item, _) = parse_canonical::<Obligation>(json).ok_or_else(invalid)?;
            count += 1;
            if !matches_unit(&item, profile, digest, source, language, 2, count) {
                return Err(invalid());
            }
            rows.push_str(line);
            rows.push('\n');
        } else if let Some(json) = line.strip_prefix("WL_PROCESS_PEER_OBLIGATION ") {
            if closed || peer_count >= 4096 {
                return Err(invalid());
            }
            peer_started = true;
            peer_count += 1;
            if !validate_peer_obligation(json, language, peer_count) {
                return Err(invalid());
            }
            peer_rows.push_str(line);
            peer_rows.push('\n');
        } else if line == r#"WL_PROCESS_PROVIDER_BOUNDARIES {"version":1}"# {
            if boundaries || count > 0 || peer_count > 0 {
                return Err(invalid());
            }
            boundaries = true;
            closed = true;
        } else if let Some(json) = line.strip_prefix("WL_PROCESS_PROVIDER_SUMMARY ") {
            let parsed = parse_mixed_summary(json, digest, count).ok_or_else(invalid)?;
            summary = Some(MixedReceipt::Closed(parsed));
        } else if let Some(json) = line.strip_prefix("WL_PROCESS_PROVIDER_INCOMPLETE ") {
            if boundaries || count > 0 || peer_count > 0 {
                return Err(invalid());
            }
            let reason = valid_incomplete(json, digest, 2).ok_or_else(invalid)?;
            summary = Some(MixedReceipt::Incomplete(reason));
        } else {
            if line.starts_with("WL_PROCESS_PROVIDER_")
                || line.starts_with("WL_PROCESS_PEER_")
                || line.starts_with("WL_PROCESS_BOUNDARY_PROFILE")
            {
                return Err(invalid());
            }
            if !line.trim().is_empty() {
                closed = true;
            }
        }
    }
    Ok(MixedUnitReceipt {
        count,
        rows_hash: format!("{:x}", Sha256::digest(rows.as_bytes())),
        peer_count,
        peer_rows_hash: format!("{:x}", Sha256::digest(peer_rows.as_bytes())),
        summary: summary.ok_or_else(invalid)?,
        boundaries,
    })
}

// Only expose the first coverage gap after both compiler passes agree
pub fn validate_mixed(
    outputs: &[(String, String)],
    sources: [&str; 2],
) -> io::Result<Option<String>> {
    let invalid = || io::Error::other("Invalid mixed process provider receipt");
    if outputs.len() != 2 || outputs[0].0 != "c" || outputs[1].0 != "rust" {
        return Err(invalid());
    }
    let (profile, digest) = cached_profile();
    let c = parse_mixed_unit(&outputs[0].0, &outputs[0].1, sources[0], profile, digest)?;
    let rust = parse_mixed_unit(&outputs[1].0, &outputs[1].1, sources[1], profile, digest)?;
    match (&c.summary, &rust.summary) {
        (MixedReceipt::Incomplete(c_reason), MixedReceipt::Incomplete(rust_reason)) => {
            if c_reason != rust_reason
                || c.count != 0
                || rust.count != 0
                || c.peer_count != 0
                || rust.peer_count != 0
            {
                return Err(invalid());
            }
            Ok(Some(c_reason.clone()))
        }
        (MixedReceipt::Closed(c_summary), MixedReceipt::Closed(rust_summary)) => {
            if (c.boundaries || rust.boundaries)
                && c.count + rust.count + c.peer_count + rust.peer_count != 0
            {
                return Err(invalid());
            }
            if c.count + rust.count > 4096
                || c.peer_count + rust.peer_count > 4096
                || [c_summary, rust_summary].iter().any(|summary| {
                    summary.c_obligations != c.count
                        || summary.rust_obligations != rust.count
                        || summary.c_obligations_sha256 != c.rows_hash
                        || summary.rust_obligations_sha256 != rust.rows_hash
                        || summary.c_peer_obligations != c.peer_count
                        || summary.rust_peer_obligations != rust.peer_count
                        || summary.c_peer_obligations_sha256 != c.peer_rows_hash
                        || summary.rust_peer_obligations_sha256 != rust.peer_rows_hash
                })
            {
                return Err(invalid());
            }
            Ok(None)
        }
        _ => Err(invalid()),
    }
}
