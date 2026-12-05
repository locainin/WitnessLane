// Finds direct pthread calls and tracks their enclosing unsafe blocks

use super::MAX_SITES;
use super::hir::{core_adt, direct_call, inherent_type, local};
use rustc_hir::intravisit::{self, Visitor};
use rustc_hir::{BlockCheckMode, Expr, ExprKind};
use rustc_middle::ty::adjustment::{Adjust, DerefAdjustKind};
use rustc_middle::ty::{self, TyCtxt, TypeckResults};
use rustc_span::def_id::{DefId, LocalDefId};
use rustc_span::symbol::sym;

pub(super) struct Operation<'tcx> {
    pub(super) owner: LocalDefId,
    pub(super) expr: &'tcx Expr<'tcx>,
    pub(super) block: &'tcx Expr<'tcx>,
    pub(super) getter: DefId,
    pub(super) pointer: &'tcx Expr<'tcx>,
    pub(super) receiver: &'tcx Expr<'tcx>,
    pub(super) name: &'static str,
}

pub(super) struct Operations<'tcx> {
    pub(super) tcx: TyCtxt<'tcx>,
    pub(super) owner: LocalDefId,
    pub(super) types: &'tcx TypeckResults<'tcx>,
    pub(super) unsafe_stack: Vec<&'tcx Expr<'tcx>>,
    pub(super) calls: Vec<Operation<'tcx>>,
    pub(super) invalid: bool,
}

fn pthread_name(tcx: TyCtxt<'_>, id: DefId) -> Option<&'static str> {
    // A same-named Rust function does not prove a foreign pthread call
    if !tcx.is_foreign_item(id) {
        return None;
    }
    let attrs = tcx.codegen_fn_attrs(id);
    let name = attrs.symbol_name.unwrap_or_else(|| tcx.item_name(id));
    match name.as_str() {
        "pthread_mutex_init" => Some("pthread_mutex_init"),
        "pthread_mutex_lock" => Some("pthread_mutex_lock"),
        "pthread_mutex_trylock" => Some("pthread_mutex_trylock"),
        "pthread_mutex_unlock" => Some("pthread_mutex_unlock"),
        "pthread_mutex_destroy" => Some("pthread_mutex_destroy"),
        _ => None,
    }
}

fn direct_receiver(types: &TypeckResults<'_>, expr: &Expr<'_>) -> bool {
    let mut source = types.expr_ty(expr);
    for adjustment in types.expr_adjustments(expr) {
        // User-defined dereferences can run hidden code inside the approved call
        if matches!(
            adjustment.kind,
            Adjust::Deref(DerefAdjustKind::Overloaded(_))
        ) && !matches!(source.peel_refs().kind(), ty::Adt(adt, _) if adt.is_box())
        {
            return false;
        }
        if !matches!(adjustment.kind, Adjust::Deref(_) | Adjust::Borrow(_)) {
            return false;
        }
        source = adjustment.target;
    }
    if local(types, expr).is_some() {
        return true;
    }
    match expr.kind {
        ExprKind::Field(base, _) => direct_receiver(types, base),
        _ => false,
    }
}

fn null_pointer<'tcx>(tcx: TyCtxt<'tcx>, types: &TypeckResults<'tcx>, expr: &Expr<'tcx>) -> bool {
    let Some((id, _, args)) = direct_call(types, expr) else {
        return false;
    };
    args.is_empty()
        && tcx.crate_name(id.krate) == sym::core
        && tcx.def_path(id).to_string_no_crate_verbose() == "::ptr::null"
}

fn getter_pointer<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    expr: &'tcx Expr<'tcx>,
) -> &'tcx Expr<'tcx> {
    let ExprKind::MethodCall(_, pointer, [], _) = expr.kind else {
        return expr;
    };
    let Some(id) = types.type_dependent_def_id(expr.hir_id) else {
        return expr;
    };
    let ty::RawPtr(target, _) = types.expr_ty(expr).kind() else {
        return expr;
    };
    // The standard cast changes only the pointee type, never the address
    if tcx.crate_name(id.krate) == sym::core
        && tcx.item_name(id).as_str() == "cast"
        && matches!(inherent_type(tcx, id), Some(value) if matches!(value.kind(), ty::RawPtr(..)))
        && core_adt(tcx, *target, "::ffi::c_void")
    {
        pointer
    } else {
        expr
    }
}

impl<'tcx> Visitor<'tcx> for Operations<'tcx> {
    fn visit_expr(&mut self, expr: &'tcx Expr<'tcx>) {
        let is_unsafe = matches!(expr.kind, ExprKind::Block(block, _) if matches!(block.rules, BlockCheckMode::UnsafeBlock(_)));
        if is_unsafe {
            self.unsafe_stack.push(expr);
        }
        if let Some((id, _, args)) = direct_call(self.types, expr)
            && let Some(name) = pthread_name(self.tcx, id)
        {
            let expected = if name == "pthread_mutex_init" { 2 } else { 1 };
            let Some(block_expr) = self.unsafe_stack.last().copied() else {
                self.invalid = true;
                intravisit::walk_expr(self, expr);
                return;
            };
            let ExprKind::Block(block, _) = block_expr.kind else {
                unreachable!()
            };
            // The pointer may flow only from the getter into this direct call
            let direct = block.stmts.is_empty()
                && block.expr.is_some_and(|inner| inner.hir_id == expr.hir_id);
            let getter_call = args.first().and_then(|arg| {
                let pointer = getter_pointer(self.tcx, self.types, arg);
                match pointer.kind {
                    ExprKind::MethodCall(_, receiver, rest, _)
                        if rest.is_empty() && direct_receiver(self.types, receiver) =>
                    {
                        self.types
                            .type_dependent_def_id(pointer.hir_id)
                            .map(|getter| (getter, pointer, receiver))
                    }
                    _ => None,
                }
            });
            if !direct
                || args.len() != expected
                || expr.span.from_expansion()
                || (name == "pthread_mutex_init" && !null_pointer(self.tcx, self.types, &args[1]))
                || getter_call.is_none()
            {
                self.invalid = true;
            } else if let Some((getter, pointer, receiver)) = getter_call {
                // An oversized group cannot be recorded completely
                if self.calls.len() == MAX_SITES {
                    self.invalid = true;
                } else {
                    self.calls.push(Operation {
                        owner: self.owner,
                        expr,
                        block: block_expr,
                        getter,
                        pointer,
                        receiver,
                        name,
                    });
                }
            }
        }
        intravisit::walk_expr(self, expr);
        if is_unsafe {
            self.unsafe_stack.pop();
        }
    }
}
