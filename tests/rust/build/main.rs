#![deny(clippy::unwrap_used)]

#[expect(
    dead_code,
    reason = "The fixture exercises selected preflight functions"
)]
#[path = "../../../src/compile/c_preflight.rs"]
mod c_preflight_impl;

mod assets;
#[path = "build_evidence.rs"]
mod build_evidence_tests;
mod c_preflight;
