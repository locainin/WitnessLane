// Records typed calls and maps their spans to the selected source file

use rustc_hir::intravisit::{self, Visitor};
use rustc_hir::{Expr, ExprKind, HirId};
use rustc_middle::ty::{self, TyCtxt, TypeckResults};
use rustc_span::Span;
use std::collections::HashSet;

use crate::inventory::{INDIRECT, Inventory, SITE_BUDGET, Site, UNKNOWN_GUARD, UNMAPPED};
use crate::operations::{GuardContent, guard_content, guard_escape, operation};
use crate::{MAX_SITES, location};

pub(super) struct Calls<'a, 'tcx> {
    pub(super) tcx: TyCtxt<'tcx>,
    pub(super) types: &'tcx TypeckResults<'tcx>,
    pub(super) inventory: &'a mut Inventory,
    pub(super) direct_callee: Option<HirId>,
}

impl<'tcx> Visitor<'tcx> for Calls<'_, 'tcx> {
    fn visit_expr(&mut self, expr: &'tcx Expr<'tcx>) {
        if matches!(expr.kind, ExprKind::Path(_)) && self.direct_callee != Some(expr.hir_id) {
            if let ty::FnDef(id, _) = self.types.expr_ty(expr).kind() {
                if operation(self.tcx, *id).is_some() {
                    self.inventory.gaps |= INDIRECT;
                    self.record(
                        "mutex-indirect",
                        "function",
                        expr.span.from_expansion(),
                        expr.span.source_callsite(),
                        expr.span.source_callsite(),
                    );
                }
            }
        }
        let target = match expr.kind {
            ExprKind::MethodCall(segment, _, _, _) => self
                .types
                .type_dependent_def_id(expr.hir_id)
                .map(|id| (id, "method", segment.ident.span)),
            ExprKind::Call(callee, _) => match self.types.expr_ty(callee).kind() {
                ty::FnDef(id, _) => Some((*id, "function", callee.span)),
                ty::FnPtr(..) => {
                    self.inventory.gaps |= INDIRECT;
                    self.record(
                        "indirect-call",
                        "function",
                        expr.span.from_expansion(),
                        expr.span.source_callsite(),
                        callee.span.source_callsite(),
                    );
                    None
                }
                _ => None,
            },
            _ => None,
        };
        if let Some((id, form, method)) = target {
            let mut selected = operation(self.tcx, id);
            if let ExprKind::Call(_, args) = expr.kind {
                if let [argument] = args
                    && guard_escape(self.tcx, id)
                {
                    match guard_content(self.tcx, self.types.expr_ty(argument), &mut HashSet::new())
                    {
                        GuardContent::Present => selected = Some("mutex-guard-escape"),
                        GuardContent::Unknown => {
                            self.inventory.gaps |= UNKNOWN_GUARD;
                            selected = Some("mutex-guard-unknown");
                        }
                        GuardContent::Absent => {}
                    }
                }
            }
            if let Some(operation) = selected {
                let expanded = expr.span.from_expansion() || method.from_expansion();
                let span = expr.span.source_callsite();
                let method = method.source_callsite();
                self.record(operation, form, expanded, span, method);
            }
        }
        // Keep a direct target from being recorded again as an indirect reference
        let previous = self.direct_callee;
        if let ExprKind::Call(callee, _) = expr.kind {
            self.direct_callee = Some(callee.hir_id);
        }
        intravisit::walk_expr(self, expr);
        self.direct_callee = previous;
    }
}

impl Calls<'_, '_> {
    fn record(
        &mut self,
        operation: &'static str,
        form: &'static str,
        expanded: bool,
        span: Span,
        method: Span,
    ) {
        let Some(start) = location(self.tcx, span.lo(), &self.inventory.source) else {
            self.inventory.gaps |= UNMAPPED;
            return;
        };
        let Some(end) = location(self.tcx, span.hi(), &self.inventory.source) else {
            self.inventory.gaps |= UNMAPPED;
            return;
        };
        let Some(method_start) = location(self.tcx, method.lo(), &self.inventory.source) else {
            self.inventory.gaps |= UNMAPPED;
            return;
        };
        let Some(method_end) = location(self.tcx, method.hi(), &self.inventory.source) else {
            self.inventory.gaps |= UNMAPPED;
            return;
        };
        if self.inventory.sites.len() == MAX_SITES {
            self.inventory.gaps |= SITE_BUDGET;
            return;
        }
        self.inventory.sites.push(Site {
            operation,
            form,
            expanded,
            start,
            method: method_start,
            method_end,
            end,
        });
    }
}
