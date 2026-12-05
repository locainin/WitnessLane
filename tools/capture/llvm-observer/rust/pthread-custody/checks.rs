// Checks that pthread initialization and destruction failures cannot continue

use super::CHECK_SOURCE;
use super::hir::{binding, body_statements, direct_call, inherent_type, local};
use super::operations::Operation;
use rustc_hir::def::Res;
use rustc_hir::intravisit::{self, Visitor};
use rustc_hir::{Expr, ExprKind, Stmt, StmtKind};
use rustc_middle::ty::{self, TyCtxt, TypeckResults};
use rustc_span::def_id::DefId;
use rustc_span::symbol::sym;
use std::path::Path;

fn single_statement<'tcx>(statements: &[&'tcx Stmt<'tcx>]) -> Option<&'tcx Expr<'tcx>> {
    let [stmt] = statements else { return None };
    match stmt.kind {
        StmtKind::Semi(expr) | StmtKind::Expr(expr) => Some(expr),
        _ => None,
    }
}

pub(super) fn checked_call<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    stmt: &Stmt<'tcx>,
    operation: &Operation<'tcx>,
) -> Option<DefId> {
    let expr = match stmt.kind {
        StmtKind::Semi(expr) | StmtKind::Expr(expr) => expr,
        _ => return None,
    };
    let (check, _, args) = direct_call(types, expr)?;
    let index = args
        .iter()
        .position(|arg| arg.hir_id == operation.block.hir_id)?;
    // Other arguments may label the failure but cannot add executable code
    if args.iter().enumerate().any(|(i, arg)| {
        i != index && !matches!(arg.kind, ExprKind::Lit(lit) if matches!(lit.node, rustc_ast::LitKind::Str(..)))
    }) || !check.is_local() || !check_abort(tcx, check, index, args.len()) {
        return None;
    }
    Some(check)
}

// Accept only the standard, always-enabled assertion as the whole statement
fn assert_operands<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    stmt: &Stmt<'tcx>,
) -> Option<(&'tcx Expr<'tcx>, &'tcx Expr<'tcx>)> {
    let expr = match stmt.kind {
        StmtKind::Semi(expr) | StmtKind::Expr(expr) => expr,
        _ => return None,
    };
    let expansion = expr.span.ctxt().outer_expn_data();
    if expansion.call_site.from_expansion()
        || !expansion
            .macro_def_id
            .is_some_and(|id| tcx.is_diagnostic_item(sym::assert_eq_macro, id))
    {
        return None;
    }
    let ExprKind::Block(block, _) = expr.kind else {
        return None;
    };
    if !block.stmts.is_empty() {
        return None;
    }
    let ExprKind::Match(subject, [arm], _) = block.expr?.kind else {
        return None;
    };
    let ExprKind::Block(body, _) = arm.body.kind else {
        return None;
    };
    let ExprKind::If(_, failure, None) = body.expr?.kind else {
        return None;
    };
    let ExprKind::Block(failure, _) = failure.kind else {
        return None;
    };
    let [_, call] = failure.stmts else {
        return None;
    };
    let StmtKind::Semi(call) = call.kind else {
        return None;
    };
    let (id, _, [_, _, _, message]) = direct_call(types, call)? else {
        return None;
    };
    let ExprKind::Path(ref path) = message.kind else {
        return None;
    };
    let Res::Def(_, none) = types.qpath_res(path, message.hir_id) else {
        return None;
    };
    // Formatting arguments can return from the constructor before failure
    if tcx.crate_name(id.krate) != sym::core
        || tcx.def_path(id).to_string_no_crate_verbose() != "::panicking::assert_failed"
        || Some(tcx.parent(none)) != tcx.lang_items().option_none_variant()
    {
        return None;
    }
    let ExprKind::Tup([left, right]) = subject.kind else {
        return None;
    };
    let ExprKind::AddrOf(rustc_hir::BorrowKind::Ref, rustc_hir::Mutability::Not, left) = left.kind
    else {
        return None;
    };
    let ExprKind::AddrOf(rustc_hir::BorrowKind::Ref, rustc_hir::Mutability::Not, right) =
        right.kind
    else {
        return None;
    };
    Some((left, right))
}

fn recorder_operand<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    expr: &'tcx Expr<'tcx>,
    source: &Path,
) -> Option<(&'tcx Expr<'tcx>, rustc_ast::LitKind, DefId)> {
    let (id, _, [value, site]) = direct_call(types, expr)? else {
        return None;
    };
    let ty::Adt(adt, args) = types.expr_ty(expr).kind() else {
        return None;
    };
    if !id.is_local()
        || tcx.item_name(id).as_str() != "new"
        || tcx.def_path_str(adt.did()) != "__witnesslane_check::Value"
        || args.types().next() != Some(tcx.types.i32)
        || !matches!(inherent_type(tcx, id)?.kind(), ty::Adt(owner, _) if owner.did() == adt.did())
    {
        return None;
    }
    // Names alone do not establish the implementation of PartialEq
    let map = tcx.sess.source_map();
    let file = map.lookup_source_file(tcx.def_span(id).lo());
    let rustc_span::FileName::Real(ref name) = file.name else {
        return None;
    };
    let expected = source.parent()?.join("check.rs").canonicalize().ok()?;
    if name.local_path()?.canonicalize().ok()? != expected
        || file.src.as_deref().map(String::as_str) != Some(CHECK_SOURCE)
        || map
            .lookup_source_file(tcx.def_span(adt.did()).lo())
            .start_pos
            != file.start_pos
    {
        return None;
    }
    let ExprKind::AddrOf(rustc_hir::BorrowKind::Ref, rustc_hir::Mutability::Not, inner) =
        value.kind
    else {
        return None;
    };
    let ExprKind::Lit(site) = site.kind else {
        return None;
    };
    if types.expr_ty(inner) != tcx.types.i32 || !matches!(site.node, rustc_ast::LitKind::CStr(..)) {
        return None;
    }
    Some((inner, site.node, id))
}

pub(super) fn checked_operands<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    stmt: &Stmt<'tcx>,
    source: &Path,
) -> Option<(&'tcx Expr<'tcx>, &'tcx Expr<'tcx>)> {
    let (left, right) = assert_operands(tcx, types, stmt)?;
    if types.expr_ty(left) == tcx.types.i32 && types.expr_ty(right) == tcx.types.i32 {
        return Some((left, right));
    }
    let (left, left_site, left_new) = recorder_operand(tcx, types, left, source)?;
    let (right, right_site, right_new) = recorder_operand(tcx, types, right, source)?;
    (left_site == right_site && left_new == right_new).then_some((left, right))
}

pub(super) fn zero_i32<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    expr: &Expr<'_>,
) -> bool {
    types.expr_ty(expr) == tcx.types.i32
        && matches!(expr.kind, ExprKind::Lit(lit) if matches!(lit.node, rustc_ast::LitKind::Int(value, _) if value.get() == 0))
}

struct EarlyExit(bool);

impl<'tcx> Visitor<'tcx> for EarlyExit {
    fn visit_expr(&mut self, expr: &'tcx Expr<'tcx>) {
        if matches!(
            expr.kind,
            ExprKind::Ret(_) | ExprKind::Break(..) | ExprKind::Continue(_)
        ) {
            self.0 = true;
        }
        intravisit::walk_expr(self, expr);
    }
}

fn check_abort<'tcx>(tcx: TyCtxt<'tcx>, id: DefId, index: usize, count: usize) -> bool {
    let Some(owner) = id.as_local() else {
        return false;
    };
    let body = tcx.hir_body_owned_by(owner);
    if body.params.len() != count {
        return false;
    }
    let Some(param) = body.params.get(index) else {
        return false;
    };
    let Some(parameter) = binding(param.pat) else {
        return false;
    };
    let types = tcx.typeck(owner);
    if types.pat_ty(param.pat) != tcx.types.i32 {
        return false;
    }
    let Some((statements, tail)) = body_statements(tcx, types, body.value) else {
        return false;
    };
    // Failed destruction is disqualified by the runtime if logging unwinds
    let branch = match (single_statement(&statements), tail) {
        (Some(expr), None) | (None, Some(expr)) => expr,
        _ => return false,
    };
    let ExprKind::If(condition, yes, None) = branch.kind else {
        return false;
    };
    let ExprKind::Binary(operator, left, right) = condition.kind else {
        return false;
    };
    if operator.node != rustc_hir::BinOpKind::Ne
        || local(types, left) != Some(parameter)
        || !matches!(right.kind, ExprKind::Lit(lit) if matches!(lit.node, rustc_ast::LitKind::Int(value, _) if value.get() == 0))
    {
        return false;
    }
    let Some((yes_statements, yes_tail)) = body_statements(tcx, types, yes) else {
        return false;
    };
    let (preceding, abort) = match yes_tail {
        Some(expr) => (yes_statements.as_slice(), expr),
        None => {
            let Some((last, preceding)) = yes_statements.split_last() else {
                return false;
            };
            let Some(abort) = single_statement(&[*last]) else {
                return false;
            };
            (preceding, abort)
        }
    };
    let mut exit = EarlyExit(false);
    // Logging before abort cannot leave the helper early
    for stmt in preceding {
        exit.visit_stmt(stmt);
    }
    if exit.0 {
        return false;
    }
    let Some((target, _, args)) = direct_call(types, abort) else {
        return false;
    };
    args.is_empty()
        && tcx.crate_name(target.krate) == sym::std
        && tcx.def_path(target).to_string_no_crate_verbose() == "::process::abort"
}
