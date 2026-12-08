// Selects capture inputs and validates bridge responses

use std::io::{self, IsTerminal, Write};

use serde_json::{Value, json};

use crate::bridge::Bridge;

pub(super) fn helper_result(response: Value) -> io::Result<Value> {
    if response["ok"] == true {
        return Ok(response);
    }
    Err(io::Error::other(
        response["message"]
            .as_str()
            .unwrap_or("Source analysis failed")
            .to_owned(),
    ))
}

pub(super) fn plan(
    bridge: &Bridge,
    source: &str,
    run_id: &str,
    inspection_id: &str,
    choice: Option<&str>,
    target_env: &[[String; 2]],
    capture_options: &Value,
) -> io::Result<Value> {
    let mut request = json!({"op":"plan", "source":source, "runId":run_id, "inspectionId":inspection_id,
        "targetEnv":target_env, "captureOptions":capture_options});
    if let Some(choice) = choice {
        request["selection"] = json!(choice);
    }
    let response = bridge.request(&request)?;
    if response["code"] != "REGION_SELECTION_REQUIRED" {
        return Ok(helper_result(response)?["plan"].clone());
    }
    let regions = response["regions"]
        .as_array()
        .ok_or_else(|| io::Error::other("No source region choices were provided"))?;
    eprintln!("Several source regions could participate. Select the one to compile:");
    let allow_none = response["allowNone"] == true;
    if allow_none {
        eprintln!("  0. No foreign source region");
    }
    for (index, region) in regions.iter().enumerate() {
        eprintln!(
            "  {}. {}: lines {}–{} ({})",
            index + 1,
            region["language"].as_str().unwrap_or("unknown language"),
            region["range"]["startLine"].as_u64().unwrap_or(0),
            region["range"]["endLine"].as_u64().unwrap_or(0),
            region["evidence"].as_str().unwrap_or("detected source")
        );
    }
    // A prompt cannot safely choose a region without an interactive terminal
    if !io::stdin().is_terminal() {
        return Err(io::Error::other(
            "Source region selection requires a terminal; run wl again interactively",
        ));
    }
    eprint!("Region number: ");
    io::stderr().flush()?;
    let mut input = String::new();
    io::stdin().read_line(&mut input)?;
    let selected = input
        .trim()
        .parse::<usize>()
        .map_err(|_| io::Error::other("Invalid region selection"))?;
    let id = if selected == 0 && allow_none {
        "none"
    } else {
        let index = selected
            .checked_sub(1)
            .filter(|index| *index < regions.len())
            .ok_or_else(|| io::Error::other("Invalid region selection"))?;
        regions[index]["id"]
            .as_str()
            .ok_or_else(|| io::Error::other("Invalid region identity"))?
    };
    request["selection"] = json!(id);
    let response = helper_result(bridge.request(&request)?)?;
    Ok(response["plan"].clone())
}

pub(super) fn text<'a>(value: &'a Value, path: &[&str]) -> io::Result<&'a str> {
    let mut current = value;
    for key in path {
        current = &current[*key];
    }
    current
        .as_str()
        .ok_or_else(|| io::Error::other(format!("Capture plan is missing {}", path.join("."))))
}
