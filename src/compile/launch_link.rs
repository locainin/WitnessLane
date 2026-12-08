// Repeat only the final link when a candidate can support loader observation

use std::io;
use std::path::{Path, PathBuf};

use super::{Builder, link_audit::LinkAuditSession};

#[derive(Clone)]
pub(super) struct Recipe {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub rust: bool,
    pub audited: bool,
}

impl Builder<'_> {
    pub(crate) fn relink_with_auditor(&mut self, auditor: &Path) -> io::Result<()> {
        let mut recipe = self
            .launch_link
            .clone()
            .ok_or_else(|| io::Error::other("Final link recipe is missing"))?;
        let path = auditor
            .to_str()
            .filter(|path| path.starts_with('/'))
            .ok_or_else(|| io::Error::other("Audit path cannot be passed to the linker"))?;
        if path.contains(',') {
            if recipe.rust {
                recipe.args.extend([
                    "-Clink-arg=-Xlinker".to_owned(),
                    "-Clink-arg=-audit".to_owned(),
                    "-Clink-arg=-Xlinker".to_owned(),
                    format!("-Clink-arg={path}"),
                ]);
            } else {
                recipe.args.extend([
                    "-Xlinker".to_owned(),
                    "-audit".to_owned(),
                    "-Xlinker".to_owned(),
                    path.to_owned(),
                ]);
            }
        } else {
            let flag = format!("-Wl,-audit,{path}");
            recipe.args.push(if recipe.rust {
                format!("-Clink-arg={flag}")
            } else {
                flag
            });
        }
        if recipe.audited {
            // Linker authorization is single-use, so a fresh session owns the second link
            drop(self.link_audit.take());
            let executable = self
                .linker_auditor
                .as_deref()
                .ok_or_else(|| io::Error::other("Link auditor is missing"))?;
            let audit = LinkAuditSession::new(self.directory, executable)?;
            self.invoke_env(&recipe.program, recipe.args, &audit.environment())?;
            self.link_audit = Some(audit);
        } else {
            self.invoke(&recipe.program, recipe.args)?;
        }
        self.verify_c_preflight(false)?;
        self.verify_auxiliary()?;
        Ok(())
    }
}
