// Runs the shared linker auditor as a standalone executable

fn main() {
    if let Err(error) = witnesslane::linker_audit::run() {
        eprintln!("Linker audit: {error}");
        std::process::exit(1);
    }
}
