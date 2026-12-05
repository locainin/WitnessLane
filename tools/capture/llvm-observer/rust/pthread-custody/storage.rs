// Checks the boxed mutex storage shape and its initializer

use super::hir::{
    approved_expression, binding, body_statements, core_adt, direct_call, inherent_type, local,
    method_id,
};
use super::operations::Operation;
use rustc_hir::{Expr, ExprKind, HirId, StructTailExpr};
use rustc_middle::ty::{self, TyCtxt, TypeckResults};
use rustc_span::def_id::DefId;
use rustc_span::symbol::sym;
use std::collections::HashSet;

pub(super) fn getter<'tcx>(
    tcx: TyCtxt<'tcx>,
    id: DefId,
    expressions: &mut HashSet<HirId>,
) -> Option<(DefId, ty::Ty<'tcx>)> {
    let owner = id.as_local()?;
    let body = tcx.hir_body_owned_by(owner);
    let [param] = body.params else { return None };
    let receiver = binding(param.pat)?;
    let types = tcx.typeck(owner);
    let (statements, tail) = body_statements(tcx, types, body.value)?;
    if !statements.is_empty() {
        return None;
    }
    let cast = tail?;
    let ExprKind::MethodCall(_, get, [], _) = cast.kind else {
        return None;
    };
    let cast_id = method_id(types, cast)?;
    if tcx.crate_name(cast_id.krate) != sym::core
        || tcx.item_name(cast_id).as_str() != "cast"
        || !matches!(inherent_type(tcx, cast_id)?.kind(), ty::RawPtr(..))
    {
        return None;
    }
    let ExprKind::MethodCall(_, field, [], _) = get.kind else {
        return None;
    };
    let get_id = method_id(types, get)?;
    if tcx.item_name(get_id).as_str() != "get"
        || !core_adt(tcx, inherent_type(tcx, get_id)?, "::cell::UnsafeCell")
    {
        return None;
    }
    let ExprKind::Field(base, _) = field.kind else {
        return None;
    };
    if local(types, base) != Some(receiver) {
        return None;
    }
    let wrapper_ty = types.expr_ty(base).peel_refs();
    let ty::Adt(wrapper, _) = wrapper_ty.kind() else {
        return None;
    };
    // Only a local wrapper with one field can establish this storage path
    if !wrapper.did().is_local()
        || wrapper.all_fields().count() != 1
        || inherent_type(tcx, id)? != wrapper_ty
    {
        return None;
    }
    let ty::Adt(boxed, box_args) = types.expr_ty(field).kind() else {
        return None;
    };
    if !boxed.is_box() {
        return None;
    }
    // Moving the outer wrapper must leave the boxed bytes at the same address
    let cell_ty = box_args.type_at(0);
    let ty::Adt(_, cell_args) = cell_ty.kind() else {
        return None;
    };
    if !core_adt(tcx, cell_ty, "::cell::UnsafeCell") {
        return None;
    }
    let uninit_ty = cell_args.type_at(0);
    let ty::Adt(_, uninit_args) = uninit_ty.kind() else {
        return None;
    };
    if !core_adt(tcx, uninit_ty, "::mem::maybe_uninit::MaybeUninit") {
        return None;
    }
    let storage = uninit_args.type_at(0);
    let ty::RawPtr(target, _) = types.expr_ty(cast).kind() else {
        return None;
    };
    if *target != storage {
        return None;
    }
    approved_expression(cast, expressions);
    expressions.insert(body.value.hir_id);
    Some((wrapper.did(), storage))
}

pub(super) fn initializer<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    expr: &'tcx Expr<'tcx>,
    wrapper: DefId,
    storage: ty::Ty<'tcx>,
) -> bool {
    let Some((constructor, _, args)) = direct_call(types, expr) else {
        return false;
    };
    let [boxed] = args else { return false };
    if !matches!(tcx.def_kind(constructor), rustc_hir::def::DefKind::Ctor(..))
        || !matches!(types.expr_ty(expr).kind(), ty::Adt(adt, _) if adt.did() == wrapper)
    {
        return false;
    }
    let Some((box_new, _, args)) = direct_call(types, boxed) else {
        return false;
    };
    let [cell] = args else { return false };
    if tcx.item_name(box_new).as_str() != "new"
        || !matches!(inherent_type(tcx, box_new), Some(value) if matches!(value.kind(), ty::Adt(adt, _) if adt.is_box()))
    {
        return false;
    }
    let Some((cell_new, _, args)) = direct_call(types, cell) else {
        return false;
    };
    let [uninit] = args else { return false };
    if tcx.item_name(cell_new).as_str() != "new"
        || !matches!(inherent_type(tcx, cell_new), Some(value) if core_adt(tcx, value, "::cell::UnsafeCell"))
    {
        return false;
    }
    let Some((uninit_new, _, args)) = direct_call(types, uninit) else {
        return false;
    };
    // The allocation starts with the exact uninitialized storage type
    if !args.is_empty() || !tcx.is_diagnostic_item(sym::maybe_uninit_uninit, uninit_new) {
        return false;
    }
    matches!(types.expr_ty(uninit).kind(), ty::Adt(_, args) if args.type_at(0) == storage)
}

pub(super) fn initialized_cell<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    expr: &'tcx Expr<'tcx>,
    storage: ty::Ty<'tcx>,
) -> bool {
    let Some((box_new, _, [cell])) = direct_call(types, expr) else {
        return false;
    };
    if tcx.item_name(box_new).as_str() != "new"
        || !matches!(inherent_type(tcx, box_new), Some(value) if matches!(value.kind(), ty::Adt(adt, _) if adt.is_box()))
    {
        return false;
    }
    let Some((cell_new, _, [value])) = direct_call(types, cell) else {
        return false;
    };
    if tcx.item_name(cell_new).as_str() != "new"
        || !matches!(inherent_type(tcx, cell_new), Some(value) if core_adt(tcx, value, "::cell::UnsafeCell"))
        || types.expr_ty(value) != storage
    {
        return false;
    }
    // Fresh literal bytes cannot expose the allocation before initialization
    let bytes = match value.kind {
        ExprKind::Struct(_, [field], StructTailExpr::None) => field.expr,
        ExprKind::Call(..) => {
            let Some((id, _, [bytes])) = direct_call(types, value) else {
                return false;
            };
            if !matches!(tcx.def_kind(id), rustc_hir::def::DefKind::Ctor(..)) {
                return false;
            }
            bytes
        }
        _ => return false,
    };
    let ExprKind::Repeat(byte, _) = bytes.kind else {
        return false;
    };
    matches!(byte.kind, ExprKind::Lit(lit) if matches!(lit.node, rustc_ast::LitKind::Int(_, _)))
}

pub(super) fn direct_cell<'tcx>(
    tcx: TyCtxt<'tcx>,
    getter: DefId,
    ops: &[Operation<'tcx>],
) -> Option<(DefId, ty::Ty<'tcx>)> {
    if tcx.item_name(getter).as_str() != "get"
        || !core_adt(tcx, inherent_type(tcx, getter)?, "::cell::UnsafeCell")
    {
        return None;
    }
    let op = ops.iter().find(|op| op.name == "pthread_mutex_lock")?;
    let types = tcx.typeck(op.owner);
    let ExprKind::Field(base, _) = op.receiver.kind else {
        return None;
    };
    let wrapper_ty = types.expr_ty(base).peel_refs();
    let ty::Adt(wrapper, _) = wrapper_ty.kind() else {
        return None;
    };
    if !wrapper.did().is_local() || wrapper.all_fields().count() != 1 {
        return None;
    }
    let ty::Adt(boxed, box_args) = types.expr_ty(op.receiver).kind() else {
        return None;
    };
    if !boxed.is_box() {
        return None;
    }
    let cell = box_args.type_at(0);
    let ty::Adt(_, cell_args) = cell.kind() else {
        return None;
    };
    if !core_adt(tcx, cell, "::cell::UnsafeCell") {
        return None;
    }
    let storage = cell_args.type_at(0);
    if !matches!(types.expr_ty(op.pointer).kind(), ty::RawPtr(target, _) if *target == storage) {
        return None;
    }
    Some((wrapper.did(), storage))
}

pub(super) fn storage_profile<'tcx>(tcx: TyCtxt<'tcx>, storage: ty::Ty<'tcx>) -> bool {
    // The pinned profile uses the glibc x86-64 pthread mutex layout
    if tcx.sess.target.llvm_target != "x86_64-unknown-linux-gnu" {
        return false;
    }
    let ty::Adt(adt, args) = storage.kind() else {
        return false;
    };
    if !adt.is_struct() || !adt.repr().c() {
        return false;
    }
    let mut fields = adt.all_fields();
    let Some(field) = fields.next() else {
        return false;
    };
    if fields.next().is_some() {
        return false;
    }
    let value = tcx
        .type_of(field.did)
        .instantiate(tcx, args)
        .skip_normalization();
    if !matches!(value.kind(), ty::Array(element, _) if *element == tcx.types.u8) {
        return false;
    }
    let env = ty::TypingEnv::fully_monomorphized();
    // Dropping storage must not run code before the allocation is released
    if storage.needs_drop(tcx, env) {
        return false;
    }
    let Ok(layout) = tcx.layout_of(env.as_query_input(storage)) else {
        return false;
    };
    layout.size.bytes() == 40 && layout.align.abi.bytes() >= 8
}
