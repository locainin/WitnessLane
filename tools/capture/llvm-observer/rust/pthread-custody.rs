// Proves a boxed pthread storage lifecycle before allowing custody evidence
// Unsupported storage shapes and unresolved operations remain unqualified

// Staged builds use flat names to keep build receipt identities stable
#[cfg_attr(wl_check_sibling, path = "rust-pthread-custody-checks.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-custody/checks.rs")]
mod checks;
#[cfg_attr(wl_check_sibling, path = "rust-pthread-custody-hir.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-custody/hir.rs")]
mod hir;
#[cfg_attr(wl_check_sibling, path = "rust-pthread-custody-lifecycle.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-custody/lifecycle.rs")]
mod lifecycle;
#[cfg_attr(wl_check_sibling, path = "rust-pthread-custody-operations.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-custody/operations.rs")]
mod operations;
#[cfg_attr(wl_check_sibling, path = "rust-pthread-custody-storage.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-custody/storage.rs")]
mod storage;

use super::{Location, MAX_SITES, location};
use hir::{approved_expression, direct_call};
use lifecycle::lifecycle;
use operations::Operations;
use rustc_hir::intravisit::Visitor;
use rustc_hir::{ExprKind, HirId};
use rustc_middle::ty::{self, TyCtxt};
use rustc_span::def_id::DefId;
use std::collections::HashSet;
use std::path::Path;
use storage::{direct_cell, getter};

// The recorder helper must be the exact source compiled with this observer
#[cfg(wl_check_sibling)]
const CHECK_SOURCE: &str = include_str!("check.rs");
#[cfg(not(wl_check_sibling))]
const CHECK_SOURCE: &str = include_str!("../../../../native/generic/check.rs");

pub(super) struct Site {
    pub(super) operation: &'static str,
    pub(super) start: Location,
    pub(super) end: Location,
    pub(super) callee: Location,
}

pub(super) struct Candidate {
    pub(super) wrapper: DefId,
    pub(super) getter: DefId,
    pub(super) expressions: HashSet<HirId>,
    pub(super) unsafe_blocks: HashSet<HirId>,
    pub(super) sites: Vec<Site>,
}

pub(super) fn candidate<'tcx>(tcx: TyCtxt<'tcx>, source: &Path) -> Option<Candidate> {
    let mut operations = Vec::new();
    for owner in tcx.hir_body_owners() {
        let types = tcx.typeck(owner);
        let mut survey = Operations {
            tcx,
            owner,
            types,
            unsafe_stack: Vec::new(),
            calls: Vec::new(),
            invalid: false,
        };
        survey.visit_body(tcx.hir_body_owned_by(owner));
        // A single unresolved operation rejects the whole custody group
        if survey.invalid {
            return None;
        }
        operations.extend(survey.calls);
        if operations.len() > MAX_SITES {
            return None;
        }
    }
    let getter_id = operations.first()?.getter;
    if operations.iter().any(|op| op.getter != getter_id) {
        return None;
    }
    let mut expressions = HashSet::new();
    let (wrapper, storage, direct) =
        if let Some((wrapper, storage)) = getter(tcx, getter_id, &mut expressions) {
            (wrapper, storage, false)
        } else {
            let (wrapper, storage) = direct_cell(tcx, getter_id, &operations)?;
            (wrapper, storage, true)
        };
    lifecycle(
        tcx,
        &operations,
        wrapper,
        storage,
        direct,
        source,
        &mut expressions,
    )?;
    let mut sites = Vec::new();
    let mut unsafe_blocks = HashSet::new();
    for op in &operations {
        let types = tcx.typeck(op.owner);
        let receiver = if direct {
            if op.name == "pthread_mutex_init" {
                None
            } else if let ExprKind::Field(base, _) = op.receiver.kind {
                Some(base)
            } else {
                return None;
            }
        } else {
            Some(op.receiver)
        };
        if receiver.is_some_and(|receiver| !matches!(types.expr_ty(receiver).peel_refs().kind(), ty::Adt(adt, _) if adt.did() == wrapper)) {
            return None;
        }
        let (_, callee, _) = direct_call(types, op.expr)?;
        let callee = location(tcx, callee.span.lo(), source)?;
        // The consumer accepts only positions inside its bounded source profile
        if callee.line > 2000 || callee.column > 65536 {
            return None;
        }
        approved_expression(op.expr, &mut expressions);
        unsafe_blocks.insert(op.block.hir_id);
        sites.push(Site {
            operation: op.name,
            start: location(tcx, op.expr.span.lo(), source)?,
            end: location(tcx, op.expr.span.hi(), source)?,
            callee,
        });
    }
    Some(Candidate {
        wrapper,
        getter: getter_id,
        expressions,
        unsafe_blocks,
        sites,
    })
}
