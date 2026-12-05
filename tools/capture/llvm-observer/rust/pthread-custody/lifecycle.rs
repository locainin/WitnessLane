// Proves construction and destruction keep custody of the mutex allocation

use super::checks::{checked_call, checked_operands, zero_i32};
use super::hir::{approved_expression, binding, body_statements, direct_call, local};
use super::operations::Operation;
use super::storage::{initialized_cell, initializer, storage_profile};
use rustc_hir::{ExprKind, HirId, StmtKind, StructTailExpr};
use rustc_middle::ty::{self, TyCtxt};
use rustc_span::def_id::DefId;
use std::collections::HashSet;
use std::path::Path;

enum Check {
    Helper(DefId),
    Assert,
}

pub(super) fn lifecycle<'tcx>(
    tcx: TyCtxt<'tcx>,
    ops: &[Operation<'tcx>],
    wrapper: DefId,
    storage: ty::Ty<'tcx>,
    direct: bool,
    source: &Path,
    expressions: &mut HashSet<HirId>,
) -> Option<()> {
    if !storage_profile(tcx, storage) {
        return None;
    }
    let mut init = ops.iter().filter(|op| op.name == "pthread_mutex_init");
    let first = init.next()?;
    // One allocation must have exactly one initialization and destruction
    if init.next().is_some() {
        return None;
    }
    let mut destroy = ops.iter().filter(|op| op.name == "pthread_mutex_destroy");
    let last = destroy.next()?;
    if destroy.next().is_some()
        || !ops.iter().any(|op| op.name == "pthread_mutex_lock")
        || !ops.iter().any(|op| op.name == "pthread_mutex_unlock")
    {
        return None;
    }
    // The constructor initializes its own allocation before returning it
    let body = tcx.hir_body_owned_by(first.owner);
    if !body.params.is_empty() {
        return None;
    }
    let types = tcx.typeck(first.owner);
    let (statements, tail) = body_statements(tcx, types, body.value)?;
    let (decl, check) = match statements.as_slice() {
        [decl, init_stmt] => (
            *decl,
            Check::Helper(checked_call(tcx, types, init_stmt, first)?),
        ),
        [decl, status, assertion] => {
            let StmtKind::Let(status) = status.kind else {
                return None;
            };
            if status.els.is_some() || status.init?.hir_id != first.block.hir_id {
                return None;
            }
            let status = binding(status.pat)?;
            let (left, right) = checked_operands(tcx, types, assertion, source)?;
            if local(types, left) != Some(status) || !zero_i32(tcx, types, right) {
                return None;
            }
            (*decl, Check::Assert)
        }
        _ => return None,
    };
    let StmtKind::Let(value) = decl.kind else {
        return None;
    };
    if value.els.is_some() {
        return None;
    }
    let variable = binding(value.pat)?;
    let constructor = value.init?;
    let tail = tail?;
    let constructed = if direct {
        let field = match tail.kind {
            ExprKind::Struct(_, [field], StructTailExpr::None) => Some(field.expr),
            ExprKind::Call(..) => direct_call(types, tail).and_then(|(id, _, args)| {
                if matches!(tcx.def_kind(id), rustc_hir::def::DefKind::Ctor(..))
                    && let [field] = args
                {
                    Some(field)
                } else {
                    None
                }
            }),
            _ => None,
        };
        matches!(types.expr_ty(tail).kind(), ty::Adt(adt, _) if adt.did() == wrapper)
            && field.is_some_and(|field| local(types, field) == Some(variable))
            && initialized_cell(tcx, types, constructor, storage)
    } else {
        local(types, tail) == Some(variable)
            && initializer(tcx, types, constructor, wrapper, storage)
    };
    if !constructed || local(types, first.receiver) != Some(variable) {
        return None;
    }
    if direct {
        // Only the checked construction may introduce the wrapper
        approved_expression(tail, expressions);
    }
    // Drop must destroy the mutex before the Box releases its allocation
    let drop_body = tcx.hir_body_owned_by(last.owner);
    let [drop_param] = drop_body.params else {
        return None;
    };
    let drop_self = binding(drop_param.pat)?;
    let drop_id = last.owner.to_def_id();
    let impl_id = tcx.impl_of_assoc(drop_id)?;
    if tcx.impl_opt_trait_id(impl_id) != tcx.lang_items().drop_trait()
        || !matches!(tcx.type_of(impl_id).instantiate_identity().skip_normalization().kind(), ty::Adt(adt, _) if adt.did() == wrapper)
    {
        return None;
    }
    let types = tcx.typeck(last.owner);
    let (statements, tail) = body_statements(tcx, types, drop_body.value)?;
    let [drop_stmt] = statements.as_slice() else {
        return None;
    };
    let receiver = match (direct, last.receiver.kind) {
        (true, ExprKind::Field(base, _)) => base,
        _ => last.receiver,
    };
    let drop_checked = match check {
        Check::Helper(id) => checked_call(tcx, types, drop_stmt, last) == Some(id),
        Check::Assert => {
            checked_operands(tcx, types, drop_stmt, source).is_some_and(|(left, right)| {
                left.hir_id == last.block.hir_id && zero_i32(tcx, types, right)
            })
        }
    };
    if tail.is_some() || local(types, receiver) != Some(drop_self) || !drop_checked {
        return None;
    }
    approved_expression(constructor, expressions);
    Some(())
}
