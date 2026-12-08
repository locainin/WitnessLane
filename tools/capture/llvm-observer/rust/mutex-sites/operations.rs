// Identifies standard mutex operations and escaping guards

use rustc_middle::ty::{self, TyCtxt};
use rustc_span::def_id::DefId;
use rustc_span::symbol::sym;
use std::collections::HashSet;

pub(super) fn operation(tcx: TyCtxt<'_>, id: DefId) -> Option<&'static str> {
    let impl_id = tcx.inherent_impl_of_assoc(id)?;
    // Only a direct ADT is accepted; unresolved aliases are not guessed
    let ty = tcx
        .type_of(impl_id)
        .instantiate_identity()
        .skip_normalization();
    let ty::Adt(adt, _) = ty.kind() else {
        return None;
    };
    let name = tcx.item_name(id);
    if tcx.crate_name(adt.did().krate) != sym::std {
        return None;
    }
    if tcx.is_diagnostic_item(sym::Mutex, adt.did()) {
        return match name.as_str() {
            "lock" => Some("mutex-lock"),
            "try_lock" => Some("mutex-try-lock"),
            _ => None,
        };
    }
    if tcx.def_path(adt.did()).to_string_no_crate_verbose() != "::sync::poison::condvar::Condvar" {
        return None;
    }
    match name.as_str() {
        "wait" => Some("condvar-wait"),
        "wait_while" => Some("condvar-wait-while"),
        "wait_timeout" => Some("condvar-wait-timeout"),
        "wait_timeout_ms" => Some("condvar-wait-timeout-ms"),
        "wait_timeout_while" => Some("condvar-wait-timeout-while"),
        "notify_one" => Some("condvar-notify-one"),
        "notify_all" => Some("condvar-notify-all"),
        _ => None,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum GuardContent {
    Present,
    Absent,
    Unknown,
}

pub(super) fn guard_content<'tcx>(
    tcx: TyCtxt<'tcx>,
    value: ty::Ty<'tcx>,
    seen: &mut HashSet<ty::Ty<'tcx>>,
) -> GuardContent {
    // Bound recursive type traversal and stop when a type was already visited
    if seen.len() >= 256 {
        return GuardContent::Unknown;
    }
    if !seen.insert(value) {
        return GuardContent::Absent;
    }
    match value.kind() {
        ty::Adt(adt, args) => {
            if tcx.is_diagnostic_item(sym::MutexGuard, adt.did()) {
                return GuardContent::Present;
            }
            if adt.is_phantom_data() {
                return GuardContent::Absent;
            }
            if adt.is_box() {
                return guard_content(tcx, args.type_at(0), seen);
            }
            let mut result = GuardContent::Absent;
            for inner in adt.all_fields().map(|field| {
                tcx.type_of(field.did)
                    .instantiate(tcx, args)
                    .skip_normalization()
            }) {
                match guard_content(tcx, inner, seen) {
                    GuardContent::Present => return GuardContent::Present,
                    GuardContent::Unknown => result = GuardContent::Unknown,
                    GuardContent::Absent => {}
                }
            }
            // A generic may be held behind an opaque pointer
            for inner in args.types() {
                if guard_content(tcx, inner, seen) != GuardContent::Absent {
                    result = GuardContent::Unknown;
                }
            }
            result
        }
        ty::Tuple(items) => {
            let mut result = GuardContent::Absent;
            for inner in items.iter() {
                match guard_content(tcx, inner, seen) {
                    GuardContent::Present => return GuardContent::Present,
                    GuardContent::Unknown => result = GuardContent::Unknown,
                    GuardContent::Absent => {}
                }
            }
            result
        }
        ty::Array(inner, _) | ty::Slice(inner) => guard_content(tcx, *inner, seen),
        ty::Param(_)
        | ty::Alias(..)
        | ty::Dynamic(..)
        | ty::Foreign(_)
        | ty::UnsafeBinder(_)
        | ty::Closure(..)
        | ty::Coroutine(..)
        | ty::CoroutineWitness(..)
        | ty::CoroutineClosure(..)
        | ty::Infer(_)
        | ty::Bound(..)
        | ty::Placeholder(_)
        | ty::Error(_) => GuardContent::Unknown,
        _ => GuardContent::Absent,
    }
}

pub(super) fn guard_escape(tcx: TyCtxt<'_>, id: DefId) -> bool {
    if tcx.is_diagnostic_item(sym::mem_forget, id) {
        return true;
    }
    let Some(impl_id) = tcx.inherent_impl_of_assoc(id) else {
        return false;
    };
    let ty = tcx
        .type_of(impl_id)
        .instantiate_identity()
        .skip_normalization();
    let name = tcx.item_name(id);
    matches!(ty.kind(), ty::Adt(adt, _) if
        (adt.is_manually_drop() && name.as_str() == "new")
        || (adt.is_box() && name.as_str() == "leak")
        || (tcx.crate_name(adt.did().krate).as_str() == "core"
            && tcx.def_path(adt.did()).to_string_no_crate_verbose() == "::mem::maybe_uninit::MaybeUninit"
            && matches!(name.as_str(), "new" | "write")))
}
