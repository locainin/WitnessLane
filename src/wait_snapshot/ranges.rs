// Selects active bounded mutex ranges without reconstructing lock ownership

use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

fn positive(record: &Value, field: &str) -> Option<u64> {
    let text = record[field].as_str()?;
    if text.starts_with('0') || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse::<u64>().ok().filter(|value| *value > 0)
}

#[must_use]
pub fn registered(probes: &str, pid: u32) -> Option<Vec<(u64, u64)>> {
    const MAX_MUTEXES: usize = 4096;
    const MAX_BYTES: u64 = 4096 * 40;
    const MAX_OFFSET: u64 = 1 << 63;
    if probes.len() > 2 * 1024 * 1024 || !probes.ends_with('\n') {
        return None;
    }
    let mut ranges = BTreeMap::<u64, u64>::new();
    let mut active = HashMap::<u64, (u64, u64)>::new();
    let mut seen = HashSet::new();
    let mut bytes = 0_u64;
    for line in probes.lines() {
        let record: Value = serde_json::from_str(line).ok()?;
        if record["pid"].as_str()?.parse::<u32>().ok()? != pid {
            return None;
        }
        match record["kind"].as_str()? {
            "lock-created" => {
                let id = positive(&record, "lockId")?;
                let start = positive(&record, "address")?;
                let size = positive(&record, "size")?;
                let mode = record["mode"].as_str()?;
                let supported_size = match mode {
                    "rust-std-mutex" => size == 4,
                    "pthread-default" | "pthread-normal" | "pthread-recursive"
                    | "pthread-errorcheck" | "pthread-unknown" => size == 40,
                    _ => false,
                };
                let end = start.checked_add(size)?;
                if record["status"] != "0"
                    || !supported_size
                    || start % 4 != 0
                    || end > MAX_OFFSET
                    || seen.contains(&id)
                    || active.len() >= MAX_MUTEXES
                    || bytes + size > MAX_BYTES
                    || (record.get("handoff").is_some()
                        && mode != "pthread-default"
                        && mode != "pthread-normal")
                    || ranges
                        .range(..=start)
                        .next_back()
                        .is_some_and(|(_, prior_end)| *prior_end > start)
                    || ranges
                        .range(start..)
                        .next()
                        .is_some_and(|(next_start, _)| *next_start < end)
                {
                    return None;
                }
                ranges.insert(start, end);
                active.insert(id, (start, end));
                seen.insert(id);
                bytes += size;
            }
            "lock-destroyed" | "lock-observation-end" => {
                let id = positive(&record, "lockId")?;
                let (start, end) = *active.get(&id)?;
                if record["status"] != "0"
                    || positive(&record, "address")? != start
                    || positive(&record, "size")? != end - start
                {
                    return None;
                }
                active.remove(&id);
                ranges.remove(&start);
                bytes -= end - start;
            }
            _ => {}
        }
    }
    Some(ranges.into_iter().collect())
}
