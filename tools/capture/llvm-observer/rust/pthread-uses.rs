// Restricts uses of a proved pthread wrapper to the checked Rust crate

#[cfg_attr(wl_check_sibling, path = "rust-pthread-uses-calls.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-uses/calls.rs")]
mod calls;
#[cfg_attr(wl_check_sibling, path = "rust-pthread-uses-type-content.rs")]
#[cfg_attr(not(wl_check_sibling), path = "pthread-uses/type_content.rs")]
mod type_content;

use type_content::{Content, contains, is_arc, relevant};

use rustc_hir::def::{DefKind, Res};
use rustc_hir::intravisit::{self, Visitor};
use rustc_hir::{
    BlockCheckMode, ByRef, Expr, ExprKind, ForeignItemKind, HirId, ItemKind, Pat, PatKind,
    UnsafeSource,
};
use rustc_middle::ty::adjustment::{Adjust, DerefAdjustKind};
use rustc_middle::ty::{self, TyCtxt, TypeckResults};
use rustc_span::def_id::{DefId, LocalDefId};
use rustc_span::symbol::sym;
use std::collections::HashSet;

struct RawBindings<'a, 'tcx> {
    types: &'tcx TypeckResults<'tcx>,
    approved: &'a HashSet<HirId>,
    bindings: &'a mut HashSet<HirId>,
}

impl<'tcx> Visitor<'tcx> for RawBindings<'_, 'tcx> {
    fn visit_expr(&mut self, expr: &'tcx Expr<'tcx>) {
        if self.approved.contains(&expr.hir_id)
            && matches!(self.types.expr_ty(expr).kind(), ty::RawPtr(..))
            && let ExprKind::Path(ref path) = expr.kind
            && let Res::Local(id) = self.types.qpath_res(path, expr.hir_id)
        {
            self.bindings.insert(id);
        }
        intravisit::walk_expr(self, expr);
    }
}

struct Uses<'a, 'tcx> {
    tcx: TyCtxt<'tcx>,
    types: &'tcx TypeckResults<'tcx>,
    wrapper: DefId,
    getter: DefId,
    comparator: Option<DefId>,
    context_binding: Option<HirId>,
    approved: &'a HashSet<HirId>,
    unsafe_blocks: &'a HashSet<HirId>,
    raw_bindings: &'a HashSet<HirId>,
    allow_projected_borrow: Option<HirId>,
    direct_callee: Option<HirId>,
    sensitive_pattern: bool,
    valid: bool,
}

impl<'tcx> Uses<'_, 'tcx> {
    fn content(&self, expr: &Expr<'tcx>) -> Content {
        contains(self.tcx, self.wrapper, self.types.expr_ty(expr))
    }

    // Taking a reference to a scalar field still borrows its sensitive owner
    fn sensitive_projection(&self, expr: &Expr<'tcx>) -> bool {
        match expr.kind {
            ExprKind::Field(base, _) | ExprKind::Index(base, _, _) | ExprKind::Unary(_, base) => {
                relevant(self.content(base)) || self.sensitive_projection(base)
            }
            _ => false,
        }
    }
}

impl<'tcx> Visitor<'tcx> for Uses<'_, 'tcx> {
    fn visit_expr(&mut self, expr: &'tcx Expr<'tcx>) {
        if !self.valid {
            return;
        }
        let approved = self.approved.contains(&expr.hir_id);
        // A guard returned to the raw-pointer callback can outlive its borrowed context
        if Some(expr.hir_id.owner.def_id.to_def_id()) == self.comparator
            && self
                .tcx
                .get_diagnostic_item(sym::MutexGuard)
                .is_some_and(|guard| relevant(contains(self.tcx, guard, self.types.expr_ty(expr))))
        {
            self.valid = false;
            return;
        }
        if self.content(expr) == Content::Exhausted {
            self.valid = false;
        }
        if !approved {
            match expr.kind {
                ExprKind::Block(block, _)
                    if matches!(
                        block.rules,
                        BlockCheckMode::UnsafeBlock(UnsafeSource::UserProvided)
                    ) && !self.unsafe_blocks.contains(&expr.hir_id) =>
                {
                    self.valid = false
                }
                ExprKind::InlineAsm(_) | ExprKind::UnsafeBinderCast(..) => self.valid = false,
                ExprKind::Path(ref path) => {
                    if self.direct_callee != Some(expr.hir_id)
                        && matches!(
                            self.types.expr_ty(expr).kind(),
                            ty::FnDef(..) | ty::FnPtr(..)
                        )
                        && relevant(self.content(expr))
                    {
                        self.valid = false;
                    }
                    match self.types.qpath_res(path, expr.hir_id) {
                        Res::Local(id) if self.raw_bindings.contains(&id) => self.valid = false,
                        Res::Def(_, id) if id == self.getter || Some(id) == self.comparator => {
                            self.valid = false
                        }
                        Res::Local(id)
                            if Some(id) == self.context_binding
                                && expr.hir_id.owner != id.owner =>
                        {
                            self.valid = false
                        }
                        _ => {}
                    }
                }
                ExprKind::Field(base, _) => {
                    if matches!(self.types.expr_ty(base).peel_refs().kind(), ty::Adt(adt, _) if adt.did() == self.wrapper)
                    {
                        self.valid = false;
                    }
                }
                ExprKind::Assign(lhs, _, _) | ExprKind::AssignOp(_, lhs, _) => {
                    if relevant(self.content(lhs)) {
                        self.valid = false;
                    }
                }
                ExprKind::AddrOf(_, _, inner)
                    if self.sensitive_projection(inner) && !relevant(self.content(expr)) =>
                {
                    self.valid = false
                }
                ExprKind::Cast(inner, _) => {
                    if relevant(self.content(expr)) || relevant(self.content(inner)) {
                        self.valid = false;
                    }
                }
                ExprKind::Call(callee, args) => {
                    let (id, generic_args) = match self.types.expr_ty(callee).kind() {
                        ty::FnDef(id, args) => (Some(*id), Some(args.skip_binder())),
                        _ => (None, None),
                    };
                    if id.is_some_and(|id| matches!(self.tcx.def_kind(id), DefKind::Ctor(..)))
                        && matches!(self.types.expr_ty(expr).kind(), ty::Adt(adt, _) if adt.did() == self.wrapper)
                    {
                        self.valid = false;
                    }
                    self.check_call(expr, id, None, args, generic_args);
                }
                ExprKind::Struct(..) if matches!(self.types.expr_ty(expr).kind(), ty::Adt(adt, _) if adt.did() == self.wrapper) => {
                    self.valid = false
                }
                ExprKind::MethodCall(_, receiver, args, _) => {
                    self.check_call(
                        expr,
                        self.types.type_dependent_def_id(expr.hir_id),
                        Some(receiver),
                        args,
                        self.types.node_args_opt(expr.hir_id),
                    );
                }
                ExprKind::Binary(_, lhs, rhs) | ExprKind::Index(lhs, rhs, _) => {
                    if self.types.type_dependent_def_id(expr.hir_id).is_some()
                        && (relevant(self.content(lhs)) || relevant(self.content(rhs)))
                    {
                        self.valid = false;
                    }
                }
                _ => {}
            }
            if matches!(self.types.expr_ty(expr).kind(), ty::RawPtr(..))
                && relevant(self.content(expr))
            {
                self.valid = false;
            }
            let mut source = self.types.expr_ty(expr);
            for adjustment in self.types.expr_adjustments(expr) {
                if self.allow_projected_borrow != Some(expr.hir_id)
                    && self.sensitive_projection(expr)
                    && matches!(adjustment.kind, Adjust::Borrow(_))
                    && !relevant(contains(self.tcx, self.wrapper, adjustment.target))
                {
                    self.valid = false;
                }
                if relevant(contains(self.tcx, self.wrapper, source)) {
                    if matches!(
                        adjustment.kind,
                        Adjust::Deref(DerefAdjustKind::Overloaded(_))
                    ) && !is_arc(self.tcx, source)
                        && !matches!(source.peel_refs().kind(), ty::Adt(adt, _) if adt.is_box())
                    {
                        self.valid = false;
                    }
                    if contains(self.tcx, self.wrapper, adjustment.target) != Content::Present {
                        self.valid = false;
                    }
                }
                source = adjustment.target;
            }
        }
        let previous_callee = self.direct_callee;
        if let ExprKind::Call(callee, _) = expr.kind {
            self.direct_callee = Some(callee.hir_id);
        }
        let previous = self.allow_projected_borrow;
        if let ExprKind::MethodCall(_, receiver, _, _) = expr.kind {
            self.allow_projected_borrow = self.types.type_dependent_def_id(expr.hir_id)
                .filter(|id| {
                    let name = self.tcx.item_name(*id);
                    (self.tcx.crate_name(id.krate) == sym::std
                        && self.tcx.def_path_str(*id) == "std::sync::Barrier::wait")
                        || (name.as_str() == "load"
                        && self.tcx.inherent_impl_of_assoc(*id).is_some_and(|impl_id| {
                            let ty = self.tcx.type_of(impl_id).instantiate_identity().skip_normalization();
                            matches!(ty.kind(), ty::Adt(adt, args)
                                if self.tcx.crate_name(adt.did().krate) == sym::core
                                    && self.tcx.def_path(adt.did()).to_string_no_crate_verbose() == "::sync::atomic::Atomic"
                                    && matches!(args.type_at(0).kind(), ty::Int(_) | ty::Uint(_) | ty::Bool))
                        }))
                        || (matches!(name.as_str(), "lock" | "try_lock")
                        && self.tcx.inherent_impl_of_assoc(*id).is_some_and(|impl_id| {
                            let ty = self.tcx.type_of(impl_id).instantiate_identity().skip_normalization();
                            matches!(ty.kind(), ty::Adt(adt, _) if self.tcx.is_diagnostic_item(sym::Mutex, adt.did()))
                        }))
                })
                .map(|_| receiver.hir_id);
        }
        intravisit::walk_expr(self, expr);
        self.allow_projected_borrow = previous;
        self.direct_callee = previous_callee;
    }

    fn visit_pat(&mut self, pat: &'tcx Pat<'tcx>) {
        let previous = self.sensitive_pattern;
        self.sensitive_pattern |=
            relevant(contains(self.tcx, self.wrapper, self.types.pat_ty(pat)));
        if self.sensitive_pattern
            && matches!(pat.kind, PatKind::Binding(..))
            && matches!(
                self.types
                    .extract_binding_mode(self.tcx.sess, pat.hir_id, pat.span)
                    .0,
                ByRef::Yes(..)
            )
            && !relevant(contains(self.tcx, self.wrapper, self.types.pat_ty(pat)))
        {
            self.valid = false;
        }
        if contains(self.tcx, self.wrapper, self.types.pat_ty(pat)) == Content::Exhausted {
            self.valid = false;
        }
        if matches!(pat.kind, PatKind::Struct(..) | PatKind::TupleStruct(..))
            && matches!(self.types.pat_ty(pat).peel_refs().kind(), ty::Adt(adt, _) if adt.did() == self.wrapper)
        {
            self.valid = false;
        }
        intravisit::walk_pat(self, pat);
        self.sensitive_pattern = previous;
    }
}

pub(super) fn closed<'tcx>(
    tcx: TyCtxt<'tcx>,
    wrapper: DefId,
    getter: DefId,
    comparator: Option<LocalDefId>,
    context_binding: Option<HirId>,
    approved_exprs: &HashSet<HirId>,
    approved_unsafe_blocks: &HashSet<HirId>,
) -> bool {
    // A custom global allocator can observe or retain the wrapper's heap storage
    if tcx.allocator_kind(()) == Some(rustc_ast::expand::allocator::AllocatorKind::Global) {
        return false;
    }
    // Foreign statics and global assembly can bypass Rust's checked call sites
    if tcx.hir_free_items().any(|id| match tcx.hir_item(id).kind {
        ItemKind::GlobalAsm { .. } => true,
        ItemKind::ForeignMod { items, .. } => items.iter().any(|item| {
            matches!(
                tcx.hir_foreign_item(*item).kind,
                ForeignItemKind::Static(..)
            )
        }),
        ItemKind::Static(..)
        | ItemKind::Const(..)
        | ItemKind::Struct(..)
        | ItemKind::Enum(..)
        | ItemKind::Union(..)
        | ItemKind::TyAlias(..) => {
            tcx.effective_visibilities(())
                .is_exported(id.owner_id.def_id)
                && contains(
                    tcx,
                    wrapper,
                    tcx.type_of(id.owner_id.def_id)
                        .instantiate_identity()
                        .skip_normalization(),
                ) != Content::Absent
        }
        _ => false,
    }) {
        return false;
    }
    let mut raw_bindings = HashSet::new();
    for owner in tcx.hir_body_owners() {
        RawBindings {
            types: tcx.typeck(owner),
            approved: approved_exprs,
            bindings: &mut raw_bindings,
        }
        .visit_body(tcx.hir_body_owned_by(owner));
    }
    for owner in tcx.hir_body_owners() {
        let id = owner.to_def_id();
        if matches!(tcx.def_kind(id), DefKind::Fn | DefKind::AssocFn)
            && (rustc_hir::find_attr!(tcx, owner, NoMangle(_))
                || rustc_hir::find_attr!(tcx, owner, ExportName { .. }))
        {
            return false;
        }
        if matches!(tcx.def_kind(id), DefKind::Fn | DefKind::AssocFn)
            && tcx.effective_visibilities(()).is_exported(owner)
        {
            let sig = tcx.fn_sig(id).instantiate_identity().skip_binder();
            if sig
                .inputs_and_output
                .iter()
                .any(|ty| contains(tcx, wrapper, ty) != Content::Absent)
            {
                return false;
            }
        }
        let mut uses = Uses {
            tcx,
            types: tcx.typeck(owner),
            wrapper,
            getter,
            comparator: comparator.map(LocalDefId::to_def_id),
            context_binding,
            approved: approved_exprs,
            unsafe_blocks: approved_unsafe_blocks,
            raw_bindings: &raw_bindings,
            allow_projected_borrow: None,
            direct_callee: None,
            sensitive_pattern: false,
            valid: true,
        };
        uses.visit_body(tcx.hir_body_owned_by(owner));
        if !uses.valid {
            return false;
        }
    }
    true
}
