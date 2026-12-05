// Finds typed standard-library mutex and condition-variable calls
// Continues the pinned compiler invocation after writing its bounded inventory
// The driver targets nightly-2026-08-01, commit ad3d0bc141a02cf446e384136d250a1f6950fed5

#![feature(rustc_private)]

#[cfg_attr(wl_check_sibling, path = "rust-mutex-sites-calls.rs")]
#[cfg_attr(not(wl_check_sibling), path = "mutex-sites/calls.rs")]
mod calls;
#[cfg_attr(wl_check_sibling, path = "rust-mutex-sites-custody.rs")]
#[cfg_attr(not(wl_check_sibling), path = "mutex-sites/custody.rs")]
mod custody;
#[cfg_attr(wl_check_sibling, path = "rust-mutex-sites-inventory.rs")]
#[cfg_attr(not(wl_check_sibling), path = "mutex-sites/inventory.rs")]
mod inventory;
#[cfg_attr(wl_check_sibling, path = "rust-mutex-sites-operations.rs")]
#[cfg_attr(not(wl_check_sibling), path = "mutex-sites/operations.rs")]
mod operations;
#[cfg_attr(wl_check_sibling, path = "rust-pthread-custody.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-custody.rs")]
mod pthread_custody;
#[cfg_attr(wl_check_sibling, path = "rust-pthread-qsort.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-qsort.rs")]
mod pthread_qsort;
#[cfg_attr(wl_check_sibling, path = "rust-pthread-uses.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-uses.rs")]
mod pthread_uses;

extern crate rustc_ast;
extern crate rustc_driver;
extern crate rustc_hir;
extern crate rustc_interface;
extern crate rustc_middle;
extern crate rustc_span;

use calls::Calls;
use inventory::Inventory;
use rustc_driver::{Callbacks, Compilation};
use rustc_hir::intravisit::Visitor;
use rustc_interface::interface;
use rustc_middle::ty::TyCtxt;
use rustc_span::FileName;
use std::env;
use std::fs;
use std::io;
use std::path::Path;

const COMPILER_VERSION: &str = "1.99.0-nightly (ad3d0bc14 2026-07-31)";
const MAX_SITES: usize = 4096;

#[derive(Clone, Copy)]
struct Location {
    line: usize,
    column: u32,
    offset: u32,
}

fn location(tcx: TyCtxt<'_>, pos: rustc_span::BytePos, source: &Path) -> Option<Location> {
    let loc = tcx.sess.source_map().lookup_char_pos(pos);
    let FileName::Real(filename) = &loc.file.name else {
        return None;
    };
    // Spans from another source cannot identify the observed file
    if fs::canonicalize(filename.local_path()?).ok()?.as_path() != source {
        return None;
    }
    Some(Location {
        line: loc.line,
        column: pos.0.checked_sub(loc.file.line_begin_pos(pos).0)? + 1,
        offset: loc.file.original_relative_byte_pos(pos).0,
    })
}

impl Callbacks for Inventory {
    fn after_analysis<'tcx>(
        &mut self,
        _compiler: &interface::Compiler,
        tcx: TyCtxt<'tcx>,
    ) -> Compilation {
        let actual = tcx
            .sess
            .io
            .input
            .opt_path()
            .and_then(|path| fs::canonicalize(path).ok());
        if actual.as_deref() != Some(self.source.as_path()) {
            self.error = Some("compiler input does not match WL_OBSERVER_SOURCE".to_owned());
            return Compilation::Stop;
        }
        for owner in tcx.hir_body_owners() {
            let types = tcx.typeck(owner);
            let body = tcx.hir_body_owned_by(owner);
            Calls {
                tcx,
                types,
                inventory: self,
                direct_callee: None,
            }
            .visit_body(body);
        }
        // Only a complete call survey can qualify a custody group
        if self.gaps == 0 {
            self.custody = custody::custody_sites(tcx, &self.source, self.sites.len());
        }
        if let Err(error) = self.write() {
            self.error = Some(format!("failed to write Rust mutex inventory: {error}"));
            return Compilation::Stop;
        }
        Compilation::Continue
    }
}

fn main() -> std::process::ExitCode {
    if rustc_interface::util::rustc_version_str() != Some(COMPILER_VERSION) {
        eprintln!("Rust mutex inventory requires the pinned compiler");
        return std::process::ExitCode::FAILURE;
    }
    let config = || -> io::Result<Inventory> {
        let source = env::var_os("WL_OBSERVER_SOURCE")
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "WL_OBSERVER_SOURCE is required",
                )
            })?;
        let output = env::var_os("WL_RUST_MUTEX_SITES")
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "WL_RUST_MUTEX_SITES is required",
                )
            })?;
        Ok(Inventory {
            source: fs::canonicalize(source)?,
            output: output.into(),
            sites: Vec::new(),
            custody: Vec::new(),
            gaps: 0,
            error: None,
        })
    };
    let mut inventory = match config() {
        Ok(inventory) => inventory,
        Err(error) => {
            eprintln!("invalid Rust mutex inventory configuration: {error}");
            return std::process::ExitCode::FAILURE;
        }
    };
    let status = rustc_driver::catch_with_exit_code(|| {
        rustc_driver::run_compiler(&env::args().collect::<Vec<_>>(), &mut inventory)
    });
    if let Some(error) = inventory.error {
        eprintln!("{error}");
        std::process::ExitCode::FAILURE
    } else {
        status
    }
}
