// Shared typed HIR checks used by the custody proof

use rustc_hir::def::Res;
use rustc_hir::intravisit::{self, Visitor};
use rustc_hir::{BlockCheckMode, Expr, ExprKind, HirId, Pat, PatKind, Stmt, StmtKind};
use rustc_middle::ty::{self, TyCtxt, TypeckResults};
use rustc_span::def_id::DefId;
use rustc_span::symbol::sym;
use std::collections::HashSet;

pub(super) fn direct_call<'tcx>(
    types: &TypeckResults<'tcx>,
    expr: &Expr<'tcx>,
) -> Option<(DefId, &'tcx Expr<'tcx>, &'tcx [Expr<'tcx>])> {
    let ExprKind::Call(callee, args) = expr.kind else {
        return None;
    };
    // The resolved path must name the exact function type being called
    let ty::FnDef(id, _) = types.expr_ty(callee).kind() else {
        return None;
    };
    let ExprKind::Path(ref path) = callee.kind else {
        return None;
    };
    match types.qpath_res(path, callee.hir_id) {
        Res::Def(_, resolved) if resolved == *id => {}
        Res::SelfCtor(_) => {}
        _ => return None,
    }
    Some((*id, callee, args))
}

pub(super) fn binding(pat: &Pat<'_>) -> Option<HirId> {
    match pat.kind {
        PatKind::Binding(_, id, _, None) => Some(id),
        _ => None,
    }
}

pub(super) fn local(types: &TypeckResults<'_>, expr: &Expr<'_>) -> Option<HirId> {
    let ExprKind::Path(ref path) = expr.kind else {
        return None;
    };
    match types.qpath_res(path, expr.hir_id) {
        Res::Local(id) => Some(id),
        _ => None,
    }
}

struct ExpressionIds<'a>(&'a mut HashSet<HirId>);
impl<'tcx> Visitor<'tcx> for ExpressionIds<'_> {
    fn visit_expr(&mut self, expr: &'tcx Expr<'tcx>) {
        // Keep each nested expression visible to the later escape checks
        self.0.insert(expr.hir_id);
        intravisit::walk_expr(self, expr);
    }
}

pub(super) fn approved_expression(expr: &Expr<'_>, ids: &mut HashSet<HirId>) {
    ExpressionIds(ids).visit_expr(expr);
}

pub(super) fn method_id(types: &TypeckResults<'_>, expr: &Expr<'_>) -> Option<DefId> {
    match expr.kind {
        ExprKind::MethodCall(_, _, _, _) => types.type_dependent_def_id(expr.hir_id),
        _ => None,
    }
}

pub(super) fn core_adt(tcx: TyCtxt<'_>, ty: ty::Ty<'_>, path: &str) -> bool {
    matches!(ty.kind(), ty::Adt(adt, _) if tcx.crate_name(adt.did().krate) == sym::core &&
        tcx.def_path(adt.did()).to_string_no_crate_verbose() == path)
}

pub(super) fn inherent_type<'tcx>(tcx: TyCtxt<'tcx>, id: DefId) -> Option<ty::Ty<'tcx>> {
    Some(
        tcx.type_of(tcx.inherent_impl_of_assoc(id)?)
            .instantiate_identity()
            .skip_normalization(),
    )
}

fn recorder_scope<'tcx>(tcx: TyCtxt<'tcx>, types: &TypeckResults<'tcx>, stmt: &Stmt<'tcx>) -> bool {
    let StmtKind::Let(value) = stmt.kind else {
        return false;
    };
    let Some(init) = value.init else { return false };
    let Some((id, _, args)) = direct_call(types, init) else {
        return false;
    };
    tcx.crate_name(id.krate).as_str() == "witness_runtime"
        && tcx.def_path_str(id) == "witness_runtime::Scope::enter"
        && args.len() == 1
        && matches!(args[0].kind, ExprKind::Lit(_))
        && value.els.is_none()
        && binding(value.pat).is_some()
}

pub(super) fn body_statements<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    expr: &'tcx Expr<'tcx>,
) -> Option<(Vec<&'tcx Stmt<'tcx>>, Option<&'tcx Expr<'tcx>>)> {
    let ExprKind::Block(block, _) = expr.kind else {
        return None;
    };
    if !matches!(block.rules, BlockCheckMode::DefaultBlock) {
        return None;
    }
    // A recorder scope is the only statement omitted from the body proof
    Some((
        block
            .stmts
            .iter()
            .filter(|stmt| !recorder_scope(tcx, types, stmt))
            .collect(),
        block.expr,
    ))
}
