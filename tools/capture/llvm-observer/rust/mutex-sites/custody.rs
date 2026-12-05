// Connects boxed pthread custody with comparator and use checks

use rustc_hir::Expr;
use rustc_hir::intravisit::{self, Visitor};
use rustc_middle::ty::{TyCtxt, TypeckResults};
use std::path::Path;

use crate::{MAX_SITES, pthread_custody, pthread_qsort, pthread_uses};

struct QsortCalls<'tcx> {
    tcx: TyCtxt<'tcx>,
    owner: rustc_span::def_id::LocalDefId,
    types: &'tcx TypeckResults<'tcx>,
    proofs: Vec<pthread_qsort::QsortProof>,
}

impl<'tcx> Visitor<'tcx> for QsortCalls<'tcx> {
    fn visit_expr(&mut self, expr: &'tcx Expr<'tcx>) {
        if self.proofs.len() < 2
            && let Some(proof) = pthread_qsort::qsort(self.tcx, self.owner, self.types, expr)
        {
            self.proofs.push(proof);
        }
        intravisit::walk_expr(self, expr);
    }
}

pub(super) fn custody_sites(
    tcx: TyCtxt<'_>,
    source: &Path,
    existing: usize,
) -> Vec<pthread_custody::Site> {
    let Some(mut candidate) = pthread_custody::candidate(tcx, source) else {
        return Vec::new();
    };
    if existing + candidate.sites.len() > MAX_SITES {
        return Vec::new();
    }
    // At most one comparator proof can extend the custody group
    let mut proofs = Vec::new();
    for owner in tcx.hir_body_owners() {
        let mut calls = QsortCalls {
            tcx,
            owner,
            types: tcx.typeck(owner),
            proofs: Vec::new(),
        };
        calls.visit_body(tcx.hir_body_owned_by(owner));
        proofs.extend(calls.proofs);
        if proofs.len() > 1 {
            return Vec::new();
        }
    }
    let mut comparator = None;
    let mut context = None;
    if let Some(proof) = proofs.pop() {
        comparator = Some(proof.comparator);
        context = Some(proof.context_binding);
        candidate.expressions.extend(proof.raw_exprs);
        candidate.unsafe_blocks.insert(proof.block);
        candidate.unsafe_blocks.extend(proof.comparator_blocks);
    }
    if pthread_uses::closed(
        tcx,
        candidate.wrapper,
        candidate.getter,
        comparator,
        context,
        &candidate.expressions,
        &candidate.unsafe_blocks,
    ) {
        candidate.sites
    } else {
        Vec::new()
    }
}
