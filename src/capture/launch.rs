// Select an audited final link only after the unaudited candidate has a supported closure

use std::ffi::OsString;
use std::io;
use std::path::Path;
use std::process::Command;

use crate::compile::Builder;
use crate::launch_observation::ExpectedObject;
use crate::prelaunch::{self, ObjectRole, Plan};

pub(super) fn plan(
    builder: &mut Builder<'_>,
    program: &Path,
    command: &Command,
    directory: &Path,
) -> io::Result<Option<Plan>> {
    let identity = match prelaunch::interpreter_identity(program) {
        Ok(Some(identity)) if prelaunch::trusted_interpreter(&identity) => identity,
        _ => return Ok(None),
    };
    let environment: Vec<(OsString, OsString)> = command
        .get_envs()
        .filter_map(|(name, value)| value.map(|value| (name.to_owned(), value.to_owned())))
        .collect();
    let auditor = directory.join("loader-audit.so");
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&auditor)?;
        file.write_all(prelaunch::auditor_bytes())?;
    }
    let Ok(candidate) = prelaunch::candidate(program, &auditor, &environment, &identity) else {
        std::fs::remove_file(auditor)?;
        return Ok(None);
    };
    builder.relink_with_auditor(&auditor)?;
    let final_identity = prelaunch::interpreter_identity(program)?
        .ok_or_else(|| io::Error::other("Audited image has no interpreter"))?;
    if final_identity.path != identity.path
        || final_identity.sha256 != identity.sha256
        || final_identity.device != identity.device
        || final_identity.inode != identity.inode
        || final_identity.build_id != identity.build_id
    {
        return Err(io::Error::other("Interpreter changed while linking"));
    }
    let plan = prelaunch::plan(program, &auditor, &environment, &identity)?;
    if !candidate.same_resolution(&plan) {
        return Err(io::Error::other(
            "Loader inputs changed during the final link",
        ));
    }
    plan.revalidate()?;
    Ok(Some(plan))
}

pub(super) fn objects(plan: &Plan) -> Vec<ExpectedObject> {
    plan.objects()
        .iter()
        .map(|item| ExpectedObject {
            role: match item.role {
                ObjectRole::Executable => crate::launch_observation::ObjectRole::Executable,
                ObjectRole::Interpreter => crate::launch_observation::ObjectRole::Interpreter,
                ObjectRole::Auditor => crate::launch_observation::ObjectRole::Auditor,
                ObjectRole::Shared => crate::launch_observation::ObjectRole::Shared,
            },
            path: item.path().to_owned(),
            sha256: item.sha256().to_owned(),
            device: item.device(),
            inode: item.inode(),
            required: item.required,
        })
        .collect()
}
