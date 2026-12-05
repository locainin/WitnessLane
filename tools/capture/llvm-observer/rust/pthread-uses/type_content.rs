// Classifies wrapper content in Rust types and borrowed thread captures

use rustc_middle::ty::{self, Ty, TyCtxt};
use rustc_span::def_id::DefId;
use rustc_span::symbol::sym;
use std::collections::HashSet;

// The limit also covers growing recursive generic types
const TYPE_LIMIT: usize = 256;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Content {
    Absent,
    Present,
    Unknown,
    Mixed,
    Exhausted,
}

pub(super) fn combine(left: Content, right: Content) -> Content {
    match (left, right) {
        (Content::Exhausted, _) | (_, Content::Exhausted) => Content::Exhausted,
        (Content::Mixed, _)
        | (_, Content::Mixed)
        | (Content::Present, Content::Unknown)
        | (Content::Unknown, Content::Present) => Content::Mixed,
        (Content::Present, _) | (_, Content::Present) => Content::Present,
        (Content::Unknown, _) | (_, Content::Unknown) => Content::Unknown,
        _ => Content::Absent,
    }
}

// A foreign type can contain a local type only through its generic arguments
fn content<'tcx>(
    tcx: TyCtxt<'tcx>,
    wrapper: DefId,
    value: Ty<'tcx>,
    seen: &mut HashSet<Ty<'tcx>>,
) -> Content {
    if seen.contains(&value) {
        return Content::Absent;
    }
    if seen.len() >= TYPE_LIMIT {
        return Content::Exhausted;
    }
    seen.insert(value);
    let mut nested = |ty| content(tcx, wrapper, ty, seen);
    match value.kind() {
        ty::Adt(adt, args) => {
            if adt.did() == wrapper {
                return Content::Present;
            }
            let mut result = Content::Absent;
            for arg in args.types() {
                result = combine(result, nested(arg));
            }
            if adt.did().is_local() {
                for field in adt.all_fields() {
                    let ty = tcx
                        .type_of(field.did)
                        .instantiate(tcx, args)
                        .skip_normalization();
                    result = combine(result, nested(ty));
                }
            }
            result
        }
        ty::Ref(_, inner, _) | ty::RawPtr(inner, _) | ty::Array(inner, _) | ty::Slice(inner) => {
            nested(*inner)
        }
        ty::Tuple(items) => items.iter().fold(Content::Absent, |result, item| {
            combine(result, nested(item))
        }),
        ty::FnDef(..) | ty::FnPtr(..) => value
            .fn_sig(tcx)
            .skip_binder()
            .inputs_and_output
            .iter()
            .fold(Content::Absent, |result, item| {
                combine(result, nested(item))
            }),
        ty::Closure(_, args) => ty::UpvarArgs::Closure(args)
            .upvar_tys()
            .iter()
            .fold(Content::Absent, |result, item| {
                combine(result, nested(item))
            }),
        ty::Coroutine(_, _)
        | ty::CoroutineClosure(_, _)
        | ty::CoroutineWitness(..)
        | ty::Param(_)
        | ty::Alias(..)
        | ty::Dynamic(..)
        | ty::Foreign(_)
        | ty::UnsafeBinder(_)
        | ty::Infer(_)
        | ty::Bound(..)
        | ty::Placeholder(_)
        | ty::Error(_) => Content::Unknown,
        _ => Content::Absent,
    }
}

pub(super) fn relevant(value: Content) -> bool {
    matches!(
        value,
        Content::Present | Content::Mixed | Content::Exhausted
    )
}

pub(super) fn contains<'tcx>(tcx: TyCtxt<'tcx>, wrapper: DefId, ty: Ty<'tcx>) -> Content {
    content(tcx, wrapper, ty, &mut HashSet::new())
}

pub(super) fn is_arc(tcx: TyCtxt<'_>, ty: Ty<'_>) -> bool {
    matches!(ty.peel_refs().kind(), ty::Adt(adt, _) if tcx.is_diagnostic_item(sym::Arc, adt.did()))
}

// A spawned closure may keep owned Arc data alive after its caller returns
// It must not retain a callback reference hidden in that data
pub(super) fn borrowed_content<'tcx>(
    tcx: TyCtxt<'tcx>,
    wrapper: DefId,
    value: Ty<'tcx>,
    seen: &mut HashSet<Ty<'tcx>>,
) -> bool {
    if seen.contains(&value) {
        return false;
    }
    if seen.len() >= TYPE_LIMIT {
        return true;
    }
    seen.insert(value);
    match value.kind() {
        ty::Ref(_, inner, _) | ty::RawPtr(inner, _) => {
            contains(tcx, wrapper, *inner) != Content::Absent
        }
        ty::Adt(adt, _) if adt.did() == wrapper => false,
        ty::Adt(adt, args) => {
            args.types()
                .any(|ty| borrowed_content(tcx, wrapper, ty, seen))
                || (adt.did().is_local()
                    && adt.all_fields().any(|field| {
                        let ty = tcx
                            .type_of(field.did)
                            .instantiate(tcx, args)
                            .skip_normalization();
                        borrowed_content(tcx, wrapper, ty, seen)
                    }))
        }
        ty::Tuple(items) => items
            .iter()
            .any(|ty| borrowed_content(tcx, wrapper, ty, seen)),
        ty::Array(inner, _) | ty::Slice(inner) => borrowed_content(tcx, wrapper, *inner, seen),
        ty::Param(_)
        | ty::Alias(..)
        | ty::Dynamic(..)
        | ty::Foreign(_)
        | ty::UnsafeBinder(_)
        | ty::Infer(_)
        | ty::Bound(..)
        | ty::Placeholder(_)
        | ty::Error(_)
        | ty::Coroutine(..)
        | ty::CoroutineClosure(..)
        | ty::CoroutineWitness(..)
        | ty::Closure(..) => true,
        _ => false,
    }
}
