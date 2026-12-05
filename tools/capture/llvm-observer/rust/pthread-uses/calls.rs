// Checks calls that may transfer access to a pthread wrapper

use super::Uses;
use super::type_content::{Content, borrowed_content, combine, contains, is_arc, relevant};
use rustc_hir::def::DefKind;
use rustc_hir::{Expr, ExprKind};
use rustc_middle::ty;
use rustc_span::def_id::DefId;
use rustc_span::hygiene::{DesugaringKind, ExpnKind};
use rustc_span::symbol::sym;
use std::collections::HashSet;

impl<'tcx> Uses<'_, 'tcx> {
    fn standard_call(&self, id: DefId, receiver: Option<&Expr<'tcx>>, args: &[Expr<'tcx>]) -> bool {
        let symbol = self.tcx.item_name(id);
        let name = symbol.as_str();
        if self.tcx.is_diagnostic_item(sym::mem_drop, id) {
            return true;
        }
        if name == "new"
            && let Some(impl_id) = self.tcx.inherent_impl_of_assoc(id)
        {
            let ty = self
                .tcx
                .type_of(impl_id)
                .instantiate_identity()
                .skip_normalization();
            if is_arc(self.tcx, ty) {
                return true;
            }
        }
        if name == "clone" && self.tcx.def_path_str(id) == "std::clone::Clone::clone" {
            return receiver
                .or_else(|| args.first())
                .is_some_and(|expr| is_arc(self.tcx, self.types.expr_ty(expr)));
        }
        if self.tcx.crate_name(id.krate) == sym::std {
            let builder_spawn = name == "spawn_scoped"
                && self.tcx.inherent_impl_of_assoc(id).is_some_and(|impl_id| {
                    let ty = self.tcx.type_of(impl_id).instantiate_identity().skip_normalization();
                    matches!(ty.kind(), ty::Adt(adt, _) if self.tcx.def_path_str(adt.did()) == "std::thread::Builder")
                });
            let scope_spawn = name == "spawn"
                && self.tcx.inherent_impl_of_assoc(id).is_some_and(|impl_id| {
                    let ty = self.tcx.type_of(impl_id).instantiate_identity().skip_normalization();
                    matches!(ty.kind(), ty::Adt(adt, _) if self.tcx.def_path_str(adt.did()) == "std::thread::Scope")
                });
            let closure = match (builder_spawn, scope_spawn, receiver, args) {
                (false, false, None, [closure])
                    if self.tcx.def_path_str(id) == "std::thread::scope" =>
                {
                    Some(closure)
                }
                (true, false, Some(_), [_, closure]) => Some(closure),
                (true, false, None, [_, _, closure]) => Some(closure),
                (false, true, Some(_), [closure]) | (false, true, None, [_, closure]) => {
                    Some(closure)
                }
                _ => None,
            };
            if let Some(closure) = closure {
                if !matches!(closure.kind, ExprKind::Closure(_)) {
                    return false;
                }
                let ty::Closure(_, closure_args) = self.types.expr_ty(closure).kind() else {
                    return false;
                };
                // Scoped threads finish before their borrowed values may be dropped
                return ty::UpvarArgs::Closure(closure_args)
                    .upvar_tys()
                    .iter()
                    .all(|ty| {
                        matches!(
                            contains(self.tcx, self.wrapper, ty),
                            Content::Absent | Content::Present
                        )
                    });
            }
        }
        if self.tcx.crate_name(id.krate) == sym::std
            && self.tcx.def_path_str(id) == "std::thread::Builder::spawn"
        {
            let Some(closure) = args.first() else {
                return false;
            };
            if !matches!(closure.kind, ExprKind::Closure(_)) {
                return false;
            }
            let ty::Closure(_, closure_args) = self.types.expr_ty(closure).kind() else {
                return false;
            };
            return ty::UpvarArgs::Closure(closure_args).upvar_tys().iter().all(
                |ty| match contains(self.tcx, self.wrapper, ty) {
                    Content::Absent => true,
                    Content::Unknown | Content::Mixed | Content::Exhausted => false,
                    Content::Present => {
                        is_arc(self.tcx, ty)
                            && !borrowed_content(self.tcx, self.wrapper, ty, &mut HashSet::new())
                    }
                },
            );
        }
        false
    }

    fn local_call(&self, id: DefId, generic_args: Option<ty::GenericArgsRef<'tcx>>) -> bool {
        if !id.is_local() || self.tcx.is_foreign_item(id) {
            return false;
        }
        // A generic body is checked before substitution, so it cannot prove a sensitive use
        !generic_args.is_some_and(|args| {
            args.types()
                .any(|ty| relevant(contains(self.tcx, self.wrapper, ty)))
        })
    }

    pub(super) fn check_call(
        &mut self,
        expr: &'tcx Expr<'tcx>,
        id: Option<DefId>,
        receiver: Option<&'tcx Expr<'tcx>>,
        args: &'tcx [Expr<'tcx>],
        generic_args: Option<ty::GenericArgsRef<'tcx>>,
    ) {
        // Native and unsafe code may access storage without a typed argument
        let Some(id) = id else {
            self.valid = false;
            return;
        };
        // This compiler-generated constructor still undergoes the argument checks below
        let format_argument = matches!(
            expr.span.ctxt().outer_expn_data().kind,
            ExpnKind::Desugaring(DesugaringKind::FormatLiteral { .. })
        ) && self.tcx.item_name(id).as_str() == "new"
            && self
                .tcx
                .inherent_impl_of_assoc(id)
                .is_some_and(|owner| self.tcx.is_diagnostic_item(sym::FmtArgumentsNew, owner));
        if self.tcx.is_foreign_item(id)
            || (matches!(self.tcx.def_kind(id), DefKind::Fn | DefKind::AssocFn)
                && self
                    .tcx
                    .fn_sig(id)
                    .instantiate_identity()
                    .skip_binder()
                    .safety()
                    .is_unsafe()
                && !format_argument)
        {
            self.valid = false;
            return;
        }
        let mut found = self.content(expr);
        if let Some(receiver) = receiver {
            found = combine(found, self.content(receiver));
        }
        for arg in args {
            found = combine(found, self.content(arg));
        }
        if let Some(generic_args) = generic_args {
            for ty in generic_args.types() {
                found = combine(found, contains(self.tcx, self.wrapper, ty));
            }
        }
        if !relevant(found) {
            return;
        }
        if matches!(found, Content::Mixed | Content::Exhausted)
            || id == self.getter
            || !(self.local_call(id, generic_args) || self.standard_call(id, receiver, args))
        {
            self.valid = false;
        }
    }
}
