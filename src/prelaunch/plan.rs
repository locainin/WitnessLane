// Dynamic loader closure resolution and prelaunch plan verification

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::cache::Cache;
use super::elf;
use super::identity::{Input, empty_preload};
use super::profile::{
    IMAGE_LIMIT, InterpreterIdentity, auditor_bytes, bad, clean_path, trusted_launch_interpreter,
};

const CACHE_LIMIT: u64 = 32 * 1024 * 1024;
const OBJECT_LIMIT: usize = 64;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ObjectRole {
    Executable,
    Interpreter,
    Auditor,
    Shared,
}

#[derive(Debug)]
pub struct Object {
    pub role: ObjectRole,
    pub soname: Option<String>,
    pub required: bool,
    input: Input,
}

impl Object {
    pub fn path(&self) -> &Path {
        &self.input.path
    }
    pub fn sha256(&self) -> &str {
        &self.input.sha256
    }
    pub const fn device(&self) -> u64 {
        self.input.device
    }
    pub const fn inode(&self) -> u64 {
        self.input.inode
    }
}

#[derive(Debug)]
pub struct Plan {
    objects: Vec<Object>,
    complete: bool,
    cache: Input,
    preload: PathBuf,
}

#[derive(Clone, Copy)]
pub enum Activation {
    Candidate,
    Audited,
}

fn soname(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 255
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._+-".contains(&byte))
}

fn environment(values: &[(OsString, OsString)]) -> io::Result<()> {
    // The caller supplies the entire environment that the child will receive
    let mut names = HashSet::new();
    for (name, value) in values {
        let name = name.as_os_str().as_bytes();
        if name.is_empty()
            || name.contains(&b'=')
            || name.contains(&0)
            || value.as_os_str().as_bytes().contains(&0)
            || !names.insert(name)
            || name.starts_with(b"LD_")
            || name == b"GLIBC_TUNABLES"
        {
            return Err(bad());
        }
    }
    Ok(())
}

fn load(
    path: &Path,
    role: ObjectRole,
    privileged: bool,
    exact: Option<&[u8]>,
) -> io::Result<(Object, elf::Image)> {
    if !clean_path(path) {
        return Err(bad());
    }
    let (input, bytes) = if matches!(
        role,
        ObjectRole::Executable | ObjectRole::Interpreter | ObjectRole::Auditor
    ) {
        Input::read_no_follow(path, IMAGE_LIMIT, privileged)?
    } else {
        Input::read(path, IMAGE_LIMIT, privileged)?
    };
    if exact.is_some_and(|expected| bytes != expected) {
        return Err(bad());
    }
    let image = elf::read(&bytes)?;
    if role != ObjectRole::Executable && image.kind != 3
        || image.needed.iter().any(|name| !soname(name))
        || image.soname.as_ref().is_some_and(|name| !soname(name))
        || image.needed.iter().collect::<HashSet<_>>().len() != image.needed.len()
    {
        return Err(bad());
    }
    let object = Object {
        role,
        soname: image.soname.clone(),
        required: role != ObjectRole::Auditor,
        input,
    };
    Ok((object, image))
}

/// Resolves and verifies the audited dynamic-loader closure for `executable`.
///
/// # Errors
///
/// Returns an error if `interpreter` is untrusted or the ELF dependency closure fails validation.
// The interpreter identity must come from trusted build or platform evidence
pub fn plan(
    executable: &Path,
    auditor: &Path,
    environment: &[(OsString, OsString)],
    interpreter: &InterpreterIdentity,
) -> io::Result<Plan> {
    reviewed(
        executable,
        auditor,
        environment,
        interpreter,
        Activation::Audited,
    )
}

/// Resolves the unaudited candidate dynamic-loader closure before relinking with the auditor.
///
/// # Errors
///
/// Returns an error if `interpreter` is untrusted or the candidate ELF closure fails validation.
pub fn candidate(
    executable: &Path,
    auditor: &Path,
    environment: &[(OsString, OsString)],
    interpreter: &InterpreterIdentity,
) -> io::Result<Plan> {
    reviewed(
        executable,
        auditor,
        environment,
        interpreter,
        Activation::Candidate,
    )
}

fn reviewed(
    executable: &Path,
    auditor: &Path,
    environment: &[(OsString, OsString)],
    interpreter: &InterpreterIdentity,
    activation: Activation,
) -> io::Result<Plan> {
    if !trusted_launch_interpreter(interpreter) {
        return Err(bad());
    }
    let plan = build(
        executable,
        auditor,
        environment,
        &interpreter.sha256,
        Path::new("/etc/ld.so.cache"),
        Path::new("/etc/ld.so.preload"),
        activation,
    )?;
    let selected = plan
        .objects
        .iter()
        .find(|object| object.role == ObjectRole::Interpreter)
        .ok_or_else(bad)?;
    if selected.path() != interpreter.path
        || selected.device() != interpreter.device
        || selected.inode() != interpreter.inode
        || selected.input.size() != interpreter.size
    {
        return Err(bad());
    }
    Ok(plan)
}

/// Builds a prelaunch dependency plan from explicit loader cache and preload paths.
///
/// # Errors
///
/// Returns an error if environment checks, ELF metadata, loader cache lookup, or revalidation fail.
pub fn build(
    executable: &Path,
    auditor: &Path,
    values: &[(OsString, OsString)],
    interpreter_sha256: &str,
    cache_path: &Path,
    preload: &Path,
    activation: Activation,
) -> io::Result<Plan> {
    environment(values)?;
    empty_preload(preload)?;
    let (cache_input, cache_bytes) = Input::read(cache_path, CACHE_LIMIT, false)?;
    let cache = Cache::new(&cache_bytes)?;
    let (main, main_image) = load(executable, ObjectRole::Executable, true, None)?;
    // Only the final linked image may name the packaged auditor
    let complete = match activation {
        Activation::Candidate if main_image.audit.is_none() => false,
        Activation::Audited if main_image.audit.as_deref() == auditor.to_str() => true,
        _ => return Err(bad()),
    };
    if main.soname.is_some() {
        return Err(bad());
    }
    let interpreter_path = Path::new(main_image.interpreter.as_deref().ok_or_else(bad)?);
    let (interpreter, interpreter_image) =
        load(interpreter_path, ObjectRole::Interpreter, false, None)?;
    if interpreter.sha256() != interpreter_sha256
        || interpreter_image.audit.is_some()
        || interpreter
            .soname
            .as_deref()
            .is_none_or(|value| !soname(value))
    {
        return Err(bad());
    }
    let (auditor_object, auditor_image) =
        load(auditor, ObjectRole::Auditor, false, Some(auditor_bytes()))?;
    if auditor_image.audit.is_some() || !auditor_image.needed.is_empty() {
        return Err(bad());
    }
    let mut identities = HashSet::new();
    for object in [&main, &interpreter, &auditor_object] {
        if !identities.insert((object.device(), object.inode())) {
            return Err(bad());
        }
    }
    let mut queue = VecDeque::from([main_image.needed, interpreter_image.needed]);
    // Walk names from ELF metadata until every dependency is accounted for
    let mut shared = BTreeMap::new();
    while let Some(names) = queue.pop_front() {
        for name in names {
            if interpreter.soname.as_deref() == Some(&name) || shared.contains_key(&name) {
                continue;
            }
            if shared.len() + 3 >= OBJECT_LIMIT {
                return Err(bad());
            }
            let path = cache.resolve(&name)?;
            let (object, image) = load(&path, ObjectRole::Shared, false, None)?;
            if object.soname.as_deref() != Some(&name)
                || image.audit.is_some()
                || !identities.insert((object.device(), object.inode()))
            {
                return Err(bad());
            }
            queue.push_back(image.needed);
            shared.insert(name, object);
        }
    }
    let mut objects = vec![main, interpreter, auditor_object];
    objects.extend(shared.into_values());
    let plan = Plan {
        objects,
        complete,
        cache: cache_input,
        preload: preload.to_owned(),
    };
    plan.revalidate()?;
    Ok(plan)
}

impl Plan {
    #[must_use]
    pub fn objects(&self) -> &[Object] {
        &self.objects
    }

    // Compare the unaudited candidate with the final relinked closure
    #[must_use]
    pub fn same_resolution(&self, final_plan: &Self) -> bool {
        !self.complete
            && final_plan.complete
            && self.preload == final_plan.preload
            && self.cache.same_identity(&final_plan.cache)
            && self.objects.len() == final_plan.objects.len()
            && self
                .objects
                .iter()
                .zip(&final_plan.objects)
                .all(|(first, second)| {
                    first.role == second.role
                        && first.required == second.required
                        && first.soname == second.soname
                        && (first.role == ObjectRole::Executable
                            || first.input.same_identity(&second.input))
                })
    }

    /// Re-verifies every file in the plan against replacement before or during launch.
    ///
    /// # Errors
    ///
    /// Returns an error if `/etc/ld.so.preload` is non-empty or any planned object identity changed.
    pub fn revalidate(&self) -> io::Result<()> {
        // Reopen each input to catch replacement before or during a launch
        empty_preload(&self.preload)?;
        self.cache.verify()?;
        for object in &self.objects {
            if matches!(
                object.role,
                ObjectRole::Executable | ObjectRole::Interpreter | ObjectRole::Auditor
            ) {
                object.input.verify_no_follow()?;
            } else {
                object.input.verify()?;
            }
        }
        Ok(())
    }
}
