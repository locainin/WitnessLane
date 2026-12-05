// Stores the bounded call inventory and writes its JSONL records

use std::fs::OpenOptions;
use std::io::{self, BufWriter, Write};
use std::path::PathBuf;

use crate::{Location, pthread_custody};

const COMMIT: &str = "ad3d0bc141a02cf446e384136d250a1f6950fed5";
pub(super) const INDIRECT: u8 = 1;
pub(super) const UNMAPPED: u8 = 2;
pub(super) const UNKNOWN_GUARD: u8 = 4;
pub(super) const SITE_BUDGET: u8 = 8;

pub(super) struct Site {
    pub(super) operation: &'static str,
    pub(super) form: &'static str,
    pub(super) expanded: bool,
    pub(super) start: Location,
    pub(super) method: Location,
    pub(super) method_end: Location,
    pub(super) end: Location,
}

pub(super) struct Inventory {
    pub(super) source: PathBuf,
    pub(super) output: PathBuf,
    pub(super) sites: Vec<Site>,
    pub(super) custody: Vec<pthread_custody::Site>,
    pub(super) gaps: u8,
    pub(super) error: Option<String>,
}

impl Inventory {
    pub(super) fn write(&self) -> io::Result<()> {
        // Keep an existing inventory intact if the output path is reused
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&self.output)?;
        let mut out = BufWriter::new(file);
        let status = if self.gaps != 0 {
            "incomplete"
        } else {
            "complete"
        };
        // Keep reason order stable for the inventory reader
        let reasons = [
            (INDIRECT, "\"indirect-call\""),
            (UNMAPPED, "\"source-unmapped\""),
            (UNKNOWN_GUARD, "\"guard-type-unknown\""),
            (SITE_BUDGET, "\"site-budget\""),
        ]
        .into_iter()
        .filter_map(|(bit, reason)| (self.gaps & bit != 0).then_some(reason))
        .collect::<Vec<_>>()
        .join(",");
        let profile = if self.custody.is_empty() {
            ""
        } else {
            ",\"custodyProfile\":\"boxed-pthread-v1\""
        };
        writeln!(
            out,
            "{{\"schema\":1,\"compiler\":\"{COMMIT}\",\"status\":\"{status}\",\"count\":{},\"reasons\":[{reasons}]{profile}}}",
            self.sites.len() + self.custody.len()
        )?;
        for site in &self.sites {
            writeln!(
                out,
                "{{\"operation\":\"{}\",\"form\":\"{}\",\"expanded\":{},\"line\":{},\"column\":{},\"endLine\":{},\"endColumn\":{},\"methodLine\":{},\"methodColumn\":{},\"methodEndLine\":{},\"methodEndColumn\":{},\"start\":{},\"end\":{},\"methodStart\":{},\"methodEnd\":{}}}",
                site.operation,
                site.form,
                site.expanded,
                site.start.line,
                site.start.column,
                site.end.line,
                site.end.column,
                site.method.line,
                site.method.column,
                site.method_end.line,
                site.method_end.column,
                site.start.offset,
                site.end.offset,
                site.method.offset,
                site.method_end.offset
            )?;
        }
        for site in &self.custody {
            writeln!(
                out,
                "{{\"kind\":\"pthread-custody\",\"operation\":\"{}\",\"group\":1,\"line\":{},\"column\":{},\"start\":{},\"end\":{}}}",
                site.operation,
                site.callee.line,
                site.callee.column,
                site.start.offset,
                site.end.offset
            )?;
        }
        out.flush()
    }
}
