// Parses source-capture flags without starting a target process
// Keeps defaults and duplicate-option rejection in one place

use std::ffi::OsString;
use std::io;

use serde_json::{Value, json};

pub struct SourceArguments {
    pub(crate) environment: Vec<[String; 2]>,
    pub(crate) options: Value,
    pub(crate) compare: bool,
    pub(crate) verbose: bool,
    pub(crate) no_open: bool,
}

fn number(
    argument: Option<&OsString>,
    option: &str,
    minimum: u64,
    maximum: u64,
) -> io::Result<u64> {
    argument
        .and_then(|value| value.to_str())
        .and_then(|value| value.parse().ok())
        .filter(|value| (minimum..=maximum).contains(value))
        .ok_or_else(|| {
            io::Error::other(format!(
                "{option} expects an integer from {minimum} to {maximum}"
            ))
        })
}

pub fn source_arguments(mut args: impl Iterator<Item = OsString>) -> io::Result<SourceArguments> {
    let mut environment = Vec::new();
    let mut options = json!({});
    let mut compare = false;
    let mut verbose = false;
    let mut no_open = false;
    while let Some(option) = args.next() {
        match option.to_str() {
            Some("--verbose" | "-v") if !verbose => {
                verbose = true;
            }
            Some("--no-open") if !no_open => {
                no_open = true;
            }
            Some("--tsan") if options["profile"].is_null() => {
                options["profile"] = json!("observe-tsan");
            }
            Some("--tsan-companion" | "--no-tsan") if options["profile"].is_null() => {
                compare = option == "--tsan-companion";
                options["profile"] = json!("observe");
            }
            Some("--env") => {
                let assignment = args.next().and_then(|value| value.into_string().ok());
                let (key, value) = assignment
                    .as_deref()
                    .and_then(|assignment| assignment.split_once('='))
                    .ok_or_else(|| {
                        io::Error::other("--env expects a UTF-8 NAME=VALUE assignment")
                    })?;
                environment.push([key.to_owned(), value.to_owned()]);
            }
            Some("--deadline") if options["deadlineMs"].is_null() => {
                options["deadlineMs"] =
                    json!(number(args.next().as_ref(), "--deadline", 1, 60)? * 1000);
            }
            Some("--archive-mib") if options["archiveBytes"].is_null() => {
                options["archiveBytes"] =
                    json!(number(args.next().as_ref(), "--archive-mib", 0, 256)? * 1024 * 1024);
            }
            Some("--focus-atomic") if options["focus"].is_null() => {
                options["focus"] = json!({"kind":"atomic"});
            }
            Some("--focus-lines") if options["focus"].is_null() => {
                let error = || {
                    io::Error::other(
                        "--focus-lines expects 1–128 unique line numbers from 1 to 2000",
                    )
                };
                let value = args
                    .next()
                    .and_then(|value| value.into_string().ok())
                    .ok_or_else(error)?;
                let mut lines = std::collections::BTreeSet::new();
                for line in value.split(',') {
                    let line = line
                        .parse::<u16>()
                        .ok()
                        .filter(|line| (1..=2000).contains(line))
                        .ok_or_else(error)?;
                    if lines.len() >= 128 || !lines.insert(line) {
                        return Err(error());
                    }
                }
                options["focus"] = json!({"kind":"source-lines","lines":lines});
            }
            _ => {
                return Err(io::Error::other(format!(
                    "Invalid or repeated capture option \"{}\"",
                    option.to_string_lossy()
                )));
            }
        }
    }
    Ok(SourceArguments {
        environment,
        options,
        compare,
        verbose,
        no_open,
    })
}
