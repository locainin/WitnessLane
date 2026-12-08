// Dispatches the private linker-audit entry before normal CLI setup
// Rejects shared, foreign, or redirected entry paths

use std::env;
use std::fs;
use std::io;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;

pub fn private_linker() -> Option<io::Result<()>> {
    let invoked = env::args_os().next()?;
    let invoked = Path::new(&invoked);
    if invoked.file_name()?.to_str()? != "wl-linker-audit" {
        return None;
    }
    Some((|| {
        let invalid = || io::Error::other("Invalid private linker entry path");
        if !invoked.is_absolute() {
            return Err(invalid());
        }
        let parent = invoked.parent().ok_or_else(invalid)?;
        let audit = env::var_os("WL_LINKER_AUDIT_DIR").ok_or_else(invalid)?;
        if Path::new(&audit).parent() != Some(parent) || parent.canonicalize()? != parent {
            return Err(io::Error::other("Invalid private linker directory"));
        }
        let directory = fs::symlink_metadata(parent)?;
        let entry = fs::symlink_metadata(invoked)?;
        let user = nix::unistd::Uid::effective().as_raw();
        if !directory.is_dir()
            || directory.uid() != user
            || directory.permissions().mode() & 0o077 != 0
        {
            return Err(io::Error::other(
                "Private linker directory is not owned and private",
            ));
        }
        if !entry.file_type().is_symlink() || entry.uid() != user {
            return Err(io::Error::other(
                "Private linker entry is not an owned symlink",
            ));
        }
        if invoked.canonicalize()? != env::current_exe()? {
            return Err(io::Error::other(
                "Private linker entry does not resolve to this executable",
            ));
        }
        witnesslane::linker_audit::run()
    })())
}
