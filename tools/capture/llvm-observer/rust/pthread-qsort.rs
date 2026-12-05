// Proves the narrow GNU qsort_r bridge used by the native observer
// Whole-crate checks must reject all other pointer uses and context escapes

extern crate rustc_abi;

use rustc_abi::ExternAbi;
use rustc_hir::def::Res;
use rustc_hir::intravisit::{self, Visitor};
use rustc_hir::{
    BindingMode, BlockCheckMode, BorrowKind, ByRef, Expr, ExprKind, HirId, Mutability, Node, Pat,
    PatKind, StmtKind, UnOp, UnsafeSource,
};
use rustc_middle::ty::{self, Ty, TyCtxt, TypeckResults};
use rustc_span::def_id::{DefId, LocalDefId};
use rustc_span::symbol::{Symbol, sym};

pub(super) struct QsortProof {
    pub(super) block: HirId,
    pub(super) comparator: LocalDefId,
    pub(super) comparator_blocks: Vec<HirId>,
    pub(super) context_binding: HirId,
    // Every expression in the verified call and conversion blocks
    pub(super) raw_exprs: Vec<HirId>,
}

fn local_path(types: &TypeckResults<'_>, expr: &Expr<'_>) -> Option<HirId> {
    let ExprKind::Path(ref path) = expr.kind else {
        return None;
    };
    match types.qpath_res(path, expr.hir_id) {
        Res::Local(id) => Some(id),
        _ => None,
    }
}

fn binding(pat: &Pat<'_>) -> Option<HirId> {
    match pat.kind {
        PatKind::Binding(BindingMode(ByRef::No, _), id, _, None) => Some(id),
        _ => None,
    }
}

fn local_binding(tcx: TyCtxt<'_>, id: HirId) -> bool {
    matches!(tcx.parent_hir_node(id), Node::LetStmt(stmt)
        if stmt.init.is_some() && binding(stmt.pat) == Some(id))
}

fn direct_method<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    expr: &'tcx Expr<'tcx>,
    name: &str,
    owner: fn(Ty<'tcx>) -> bool,
) -> Option<&'tcx Expr<'tcx>> {
    let ExprKind::MethodCall(_, receiver, [], _) = expr.kind else {
        return None;
    };
    let id = types.type_dependent_def_id(expr.hir_id)?;
    if tcx.crate_name(id.krate) != sym::core || tcx.item_name(id).as_str() != name {
        return None;
    }
    let implementation = tcx.inherent_impl_of_assoc(id)?;
    let self_ty = tcx
        .type_of(implementation)
        .instantiate_identity()
        .skip_normalization();
    owner(self_ty).then_some(receiver)
}

fn slice(ty: Ty<'_>) -> bool {
    matches!(ty.kind(), ty::Slice(_))
}
fn const_ptr(ty: Ty<'_>) -> bool {
    matches!(ty.kind(), ty::RawPtr(_, Mutability::Not))
}
fn mut_ptr(ty: Ty<'_>) -> bool {
    matches!(ty.kind(), ty::RawPtr(_, Mutability::Mut))
}

fn pointer_to<'tcx>(ty: Ty<'tcx>, pointee: Ty<'tcx>, mutability: Mutability) -> bool {
    matches!(ty.kind(), ty::RawPtr(inner, m) if *inner == pointee && *m == mutability)
}

fn void_type(tcx: TyCtxt<'_>, ty: Ty<'_>) -> bool {
    matches!(ty.kind(), ty::Adt(adt, _) if tcx.crate_name(adt.did().krate) == sym::core
        && tcx.def_path(adt.did()).to_string_no_crate_verbose() == "::ffi::c_void")
}

fn direct_function<'tcx>(types: &TypeckResults<'tcx>, expr: &Expr<'_>) -> Option<DefId> {
    let ExprKind::Path(ref path) = expr.kind else {
        return None;
    };
    // A local alias can have a function-item type but is not a direct path
    match (
        types.qpath_res(path, expr.hir_id),
        types.expr_ty(expr).kind(),
    ) {
        (Res::Def(_, resolved), ty::FnDef(id, _)) if resolved == *id => Some(*id),
        _ => None,
    }
}

fn c_signature<'tcx>(tcx: TyCtxt<'tcx>, id: DefId, void: Ty<'tcx>, comparator: bool) -> bool {
    let sig = tcx
        .fn_sig(id)
        .instantiate_identity()
        .skip_normalization()
        .skip_binder();
    if sig.abi() != (ExternAbi::C { unwind: false })
        || !sig.safety().is_unsafe()
        || sig.c_variadic()
    {
        return false;
    }
    if comparator {
        matches!(sig.inputs(), [a, b, ctx]
            if pointer_to(*a, void, Mutability::Not)
                && pointer_to(*b, void, Mutability::Not)
                && pointer_to(*ctx, void, Mutability::Mut)
                && sig.output() == tcx.types.i32)
    } else {
        matches!(sig.inputs(), [base, count, size, callback, ctx]
            if pointer_to(*base, void, Mutability::Mut)
                && *count == tcx.types.usize && *size == tcx.types.usize
                && matches!(callback.kind(), ty::FnPtr(..))
                && pointer_to(*ctx, void, Mutability::Mut)
                && sig.output() == tcx.types.unit)
    }
}

fn read_element<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    expr: &'tcx Expr<'tcx>,
    parameter: HirId,
    element: Ty<'tcx>,
) -> Option<()> {
    let cast = direct_method(tcx, types, expr, "read_unaligned", const_ptr)?;
    let arg = direct_method(tcx, types, cast, "cast", const_ptr)?;
    (local_path(types, arg) == Some(parameter)
        && pointer_to(types.expr_ty(cast), element, Mutability::Not)
        && types.expr_ty(expr) == element)
        .then_some(())
}

fn context_ref<'tcx>(
    tcx: TyCtxt<'tcx>,
    types: &TypeckResults<'tcx>,
    expr: &'tcx Expr<'tcx>,
    parameter: HirId,
    context: Ty<'tcx>,
) -> Option<()> {
    let ExprKind::AddrOf(BorrowKind::Ref, Mutability::Not, deref) = expr.kind else {
        return None;
    };
    let ExprKind::Unary(UnOp::Deref, cast) = deref.kind else {
        return None;
    };
    let arg = direct_method(tcx, types, cast, "cast", mut_ptr)?;
    (local_path(types, arg) == Some(parameter)
        && pointer_to(types.expr_ty(cast), context, Mutability::Mut)
        && matches!(types.expr_ty(expr).kind(), ty::Ref(_, inner, Mutability::Not) if *inner == context))
        .then_some(())
}

struct ExprIds {
    ids: Vec<HirId>,
}
impl<'tcx> Visitor<'tcx> for ExprIds {
    fn visit_expr(&mut self, expr: &'tcx Expr<'tcx>) {
        self.ids.push(expr.hir_id);
        intravisit::walk_expr(self, expr);
    }
}

fn immutable_binding(pat: &Pat<'_>) -> Option<HirId> {
    match pat.kind {
        PatKind::Binding(BindingMode(ByRef::No, Mutability::Not), id, _, None) => Some(id),
        _ => None,
    }
}

fn comparator_conversion<'tcx>(
    tcx: TyCtxt<'tcx>,
    id: LocalDefId,
    element: Ty<'tcx>,
    context: Ty<'tcx>,
) -> Option<(Vec<&'tcx Expr<'tcx>>, HirId)> {
    let Node::Item(item) = tcx.hir_node_by_def_id(id) else {
        return None;
    };
    if !matches!(item.kind, rustc_hir::ItemKind::Fn { .. }) || tcx.generics_of(id).count() != 0 {
        return None;
    }
    let body = tcx.hir_body_owned_by(id);
    let [a, b, arg] = body.params else {
        return None;
    };
    let parameters = [
        immutable_binding(a.pat)?,
        immutable_binding(b.pat)?,
        immutable_binding(arg.pat)?,
    ];
    let types = tcx.typeck(id);
    let ExprKind::Block(body_block, _) = body.value.kind else {
        return None;
    };
    // Each callback input must have one audited conversion in a direct local binding
    let mut reads = [false, false];
    let mut context_binding = None;
    let mut blocks = Vec::new();
    for stmt in body_block.stmts {
        let StmtKind::Let(local) = stmt.kind else {
            continue;
        };
        let Some(block_expr) = local.init else {
            continue;
        };
        let ExprKind::Block(block, _) = block_expr.kind else {
            continue;
        };
        if !matches!(
            block.rules,
            BlockCheckMode::UnsafeBlock(UnsafeSource::UserProvided)
        ) || !block.stmts.is_empty()
        {
            continue;
        }
        let Some(value) = block.expr else { continue };
        if let PatKind::Tuple(patterns, dots) = local.pat.kind {
            let [left_pat, right_pat, ctx_pat] = patterns else {
                continue;
            };
            let ExprKind::Tup([left, right, ctx]) = value.kind else {
                continue;
            };
            let (Some(_), Some(_), Some(ctx_id)) = (
                binding(left_pat),
                binding(right_pat),
                immutable_binding(ctx_pat),
            ) else {
                continue;
            };
            if dots.as_opt_usize().is_none()
                && read_element(tcx, types, left, parameters[0], element).is_some()
                && read_element(tcx, types, right, parameters[1], element).is_some()
                && context_ref(tcx, types, ctx, parameters[2], context).is_some()
            {
                if reads[0] || reads[1] || context_binding.is_some() {
                    return None;
                }
                reads = [true, true];
                context_binding = Some(ctx_id);
                blocks.push(block_expr);
            }
            continue;
        }
        let Some(id) = immutable_binding(local.pat) else {
            continue;
        };
        if read_element(tcx, types, value, parameters[0], element).is_some() {
            if reads[0] {
                return None;
            }
            reads[0] = true;
        } else if read_element(tcx, types, value, parameters[1], element).is_some() {
            if reads[1] {
                return None;
            }
            reads[1] = true;
        } else if context_ref(tcx, types, value, parameters[2], context).is_some() {
            if context_binding.replace(id).is_some() {
                return None;
            }
        } else {
            continue;
        }
        blocks.push(block_expr);
    }
    if reads != [true, true] {
        return None;
    }
    Some((blocks, context_binding?))
}

pub(super) fn qsort<'tcx>(
    tcx: TyCtxt<'tcx>,
    owner: LocalDefId,
    types: &'tcx TypeckResults<'tcx>,
    expr: &'tcx Expr<'tcx>,
) -> Option<QsortProof> {
    if expr.hir_id.owner.def_id != owner {
        return None;
    }
    let ExprKind::Block(block, _) = expr.kind else {
        return None;
    };
    if !matches!(
        block.rules,
        BlockCheckMode::UnsafeBlock(UnsafeSource::UserProvided)
    ) || block.expr.is_some()
    {
        return None;
    }
    let [stmt] = block.stmts else { return None };
    let StmtKind::Semi(call) = stmt.kind else {
        return None;
    };
    let ExprKind::Call(callee, [base, count, size, cmp, ctx]) = call.kind else {
        return None;
    };
    let foreign = direct_function(types, callee)?;
    if !tcx.is_foreign_item(foreign) {
        return None;
    }
    let attrs = tcx.codegen_fn_attrs(foreign);
    if attrs
        .symbol_name
        .unwrap_or_else(|| tcx.item_name(foreign))
        .as_str()
        != "qsort_r"
    {
        return None;
    }
    let ty::RawPtr(void, Mutability::Mut) = types.expr_ty(base).kind() else {
        return None;
    };
    if !void_type(tcx, *void) || !c_signature(tcx, foreign, *void, false) {
        return None;
    }

    let base_inner = direct_method(tcx, types, base, "cast", mut_ptr)?;
    let array_expr = direct_method(tcx, types, base_inner, "as_mut_ptr", slice)?;
    let array = local_path(types, array_expr)?;
    if !local_binding(tcx, array) {
        return None;
    }
    let ty::Array(element, _) = types.expr_ty(array_expr).kind() else {
        return None;
    };
    // Integer elements can be copied and reordered without invalidating their values
    if !matches!(element.kind(), ty::Int(_) | ty::Uint(_))
        || !pointer_to(types.expr_ty(base_inner), *element, Mutability::Mut)
    {
        return None;
    }
    let count_array = direct_method(tcx, types, count, "len", slice)?;
    if local_path(types, count_array) != Some(array) {
        return None;
    }
    let ExprKind::Call(size_fn, []) = size.kind else {
        return None;
    };
    let size_id = direct_function(types, size_fn)?;
    let ty::FnDef(_, size_args) = types.expr_ty(size_fn).kind() else {
        return None;
    };
    if !tcx.is_diagnostic_item(Symbol::intern("mem_size_of"), size_id)
        || size_args.skip_binder().type_at(0) != *element
    {
        return None;
    }

    let ctx_cast = direct_method(tcx, types, ctx, "cast", mut_ptr)?;
    let ExprKind::Cast(ctx_borrow, _) = ctx_cast.kind else {
        return None;
    };
    let ExprKind::AddrOf(BorrowKind::Ref, Mutability::Mut, ctx_expr) = ctx_borrow.kind else {
        return None;
    };
    let ctx_id = local_path(types, ctx_expr)?;
    // Separate local objects keep the shared context outside the sorted allocation
    if ctx_id == array || !local_binding(tcx, ctx_id) {
        return None;
    }
    let context = types.expr_ty(ctx_expr);
    if !pointer_to(types.expr_ty(ctx_cast), context, Mutability::Mut) {
        return None;
    }

    let comparator = direct_function(types, cmp)?.as_local()?;
    if !c_signature(tcx, comparator.to_def_id(), *void, true) {
        return None;
    }
    let (callback_blocks, context_binding) =
        comparator_conversion(tcx, comparator, *element, context)?;
    let mut approved = ExprIds { ids: Vec::new() };
    approved.visit_expr(expr);
    for block in &callback_blocks {
        approved.visit_expr(block);
    }
    Some(QsortProof {
        block: expr.hir_id,
        comparator,
        comparator_blocks: callback_blocks.iter().map(|block| block.hir_id).collect(),
        context_binding,
        raw_exprs: approved.ids,
    })
}
