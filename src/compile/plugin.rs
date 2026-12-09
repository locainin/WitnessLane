// Builds and caches the LLVM observer pass plugin with header-stat fast validation

use std::fs::{self, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::process::{self, Limits, Termination};

use super::assets;
use super::c_preflight;
use super::cache::{cache_key, file_digest};
use super::{Builder, CompilerTools, compiler_config_flags};

fn header_stat_line(path: &Path) -> io::Result<String> {
    let meta = fs::metadata(path)?;
    if !meta.is_file() {
        return Err(io::Error::other("Non-regular observer header"));
    }
    Ok(format!(
        "{}:{}:{}:{}:{}:{}:{}\t{}",
        meta.dev(),
        meta.ino(),
        meta.len(),
        meta.mtime(),
        meta.mtime_nsec(),
        meta.ctime(),
        meta.ctime_nsec(),
        path.to_str()
            .ok_or_else(|| io::Error::other("Non-UTF-8 observer header path"))?
    ))
}

fn observer_deps_valid(artifact: &Path) -> bool {
    const MAX_DEPS_BYTES: u64 = 1_048_576;
    let Some(dir) = artifact.parent() else {
        return false;
    };
    let Ok(file) = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(dir.join("observer-deps.txt"))
    else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    if !meta.is_file()
        || meta.uid() != nix::unistd::Uid::effective().as_raw()
        || meta.nlink() != 1
        || meta.permissions().mode() & 0o077 != 0
        || meta.len() > MAX_DEPS_BYTES
    {
        return false;
    }
    let mut text = String::new();
    if file
        .take(MAX_DEPS_BYTES + 1)
        .read_to_string(&mut text)
        .is_err()
        || text.len() as u64 > MAX_DEPS_BYTES
    {
        return false;
    }
    let mut count = 0usize;
    for line in text.lines() {
        let Some((_, path)) = line.split_once('\t') else {
            return false;
        };
        let Ok(current) = header_stat_line(Path::new(path)) else {
            return false;
        };
        if current != line {
            return false;
        }
        count += 1;
    }
    count > 0
}

fn write_observer_deps(artifact: &Path, depfile: &Path, work_dir: &Path) {
    let Some(dir) = artifact.parent() else {
        return;
    };
    let Ok(raw) = fs::read(depfile) else {
        return;
    };
    let Ok(deps) =
        c_preflight::parse_dependencies(&raw, work_dir, &work_dir.join("observer-pass.cpp"))
    else {
        return;
    };
    let mut lines = Vec::with_capacity(deps.len());
    for path in deps {
        // Local staged headers are already hashed directly into fast_key
        if path.starts_with(work_dir) {
            continue;
        }
        let Ok(line) = header_stat_line(&path) else {
            return;
        };
        lines.push(line);
    }
    if lines.is_empty() {
        return;
    }
    let body = format!("{}\n", lines.join("\n"));
    let Ok(mut temp) = tempfile::Builder::new()
        .prefix(".observer-deps.")
        .tempfile_in(dir)
    else {
        return;
    };
    if io::Write::write_all(&mut temp, body.as_bytes()).is_ok()
        && temp.as_file().sync_all().is_ok()
        && temp.persist(dir.join("observer-deps.txt")).is_ok()
        && let Ok(parent) = fs::File::open(dir)
    {
        let _ = parent.sync_all();
    }
}

fn verify_observer_plugin(opt: &Path, plugin: &Path, work_dir: &Path) -> io::Result<()> {
    let probe = tempfile::Builder::new()
        .prefix(".observer-probe-")
        .suffix(".ll")
        .tempfile_in(work_dir)?;
    // LD_BIND_NOW=1 forces eager resolution of every PLT symbol at dlopen() time so
    // any symbol missing from a static opt binary fails here instead of mid-capture.
    let mut command = Command::new(opt);
    command
        .current_dir(work_dir)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", work_dir)
        .env("TMPDIR", work_dir)
        .env("LANG", "C")
        .env("LD_BIND_NOW", "1")
        .arg("-load-pass-plugin")
        .arg(plugin)
        .args(["-passes=no-op-module", "-disable-output"])
        .arg(probe.path());
    let output = process::run(
        command,
        Limits {
            deadline: Duration::from_secs(15),
            output_bytes: 65_536,
        },
        None,
    )?;
    if output.termination == Termination::Exited(0) {
        return Ok(());
    }
    if output.termination == Termination::Canceled {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "Compiler observer plugin check canceled",
        ));
    }
    let detail = String::from_utf8_lossy(&output.stderr);
    let summary = detail.trim();
    Err(io::Error::other(format!(
        "Compiler observer plugin failed to load in {} ({:?}): {}. Ensure your LLVM 23.1.5 opt supports -load-pass-plugin (shared libLLVM or a plugin-enabled build).",
        opt.display(),
        output.termination,
        if summary.is_empty() {
            "no diagnostic output"
        } else {
            summary
        }
    )))
}

impl Builder<'_> {
    fn preprocess_observer_plugin(
        &mut self,
        tools: &CompilerTools,
        plugin_flags: &[String],
        prefix_map: &str,
    ) -> io::Result<(Vec<u8>, tempfile::NamedTempFile)> {
        let preprocessed = tempfile::NamedTempFile::new_in(self.directory)?;
        let depfile = tempfile::NamedTempFile::new_in(self.directory)?;
        let mut args = vec![
            "-fPIC".into(),
            "-shared".into(),
            self.path("observer-pass.cpp"),
            "-o".into(),
            preprocessed.path().to_string_lossy().into_owned(),
            "-MD".into(),
            "-MF".into(),
            depfile.path().to_string_lossy().into_owned(),
            "-MT".into(),
            "wl-dependencies".into(),
        ];
        args.extend(plugin_flags.iter().cloned());
        args.extend([prefix_map.to_owned(), "-E".into(), "-P".into()]);
        self.invoke(&tools.cxx, args)?;
        Ok((file_digest(preprocessed.path())?, depfile))
    }

    fn compile_observer_plugin(
        &mut self,
        tools: &CompilerTools,
        plugin_flags: Vec<String>,
        prefix_map: String,
        plugin_key: &str,
        fast_key: &str,
        depfile: &Path,
    ) -> io::Result<PathBuf> {
        let built = self.directory.join("observer.so");
        let mut args = vec![
            "-fPIC".into(),
            "-shared".into(),
            self.path("observer-pass.cpp"),
            "-o".into(),
            built.to_string_lossy().into_owned(),
        ];
        args.extend(plugin_flags);
        args.push(prefix_map);
        self.invoke(&tools.cxx, args)?;
        verify_observer_plugin(&tools.opt, &built, self.directory)?;
        let stored = self.built_artifact(plugin_key, "observer.so", built)?;
        if let Ok(Some(fast_stored)) = self.store_fast_artifact(fast_key, "observer.so", &stored) {
            write_observer_deps(&fast_stored, depfile, self.directory);
        }
        Ok(stored)
    }

    fn llvm_config_output(&mut self, tools: &CompilerTools) -> io::Result<String> {
        // Pass plugins must NOT link LLVM libraries (--ldflags/--libs): on static LLVM builds
        // (including the official LLVM 23.1.5 Linux tarball), linking libLLVM*.a into observer.so
        // duplicates global cl::opt registrations and aborts inside opt's dlopen().
        // Leaving LLVM symbols undefined resolves them directly against opt's loaded LLVM runtime.
        self.invoke(
            &tools.config,
            ["--version", "--cxxflags"]
                .into_iter()
                .map(str::to_owned)
                .collect(),
        )
    }

    pub(super) fn build_observer_plugin(&mut self, tools: &CompilerTools) -> io::Result<PathBuf> {
        let config = self.llvm_config_output(tools)?;
        let plugin_flags = compiler_config_flags(&config)?;
        let source = crate::private::read_bounded_regular(
            &self.directory.join("observer-pass.cpp"),
            u64::try_from(assets::COMPILER_PASS_BYTES).map_err(io::Error::other)?,
        )?;
        let component_headers: Vec<Vec<u8>> = assets::observer_header_names()
            .map(|name| {
                crate::private::read_bounded_regular(&self.directory.join(name), 192 * 1024)
            })
            .collect::<io::Result<_>>()?;
        let compiler_digest = file_digest(&tools.cxx)?;
        let compiler_path = tools.cxx.to_string_lossy();
        let flags_key = ["-fPIC", "-shared"].join("\0");
        let prefix_option = "-ffile-prefix-map";
        let normalized_prefix = format!("{prefix_option}=<work>=.");
        let prefix_map = format!("{prefix_option}={}=.", self.directory.display());
        let mut fast_inputs: Vec<&[u8]> = vec![
            b"observer-plugin-fast-v2",
            flags_key.as_bytes(),
            normalized_prefix.as_bytes(),
            &source,
        ];
        fast_inputs.extend(component_headers.iter().map(Vec::as_slice));
        fast_inputs.extend([
            compiler_digest.as_slice(),
            compiler_path.as_bytes(),
            tools.cxx_version.as_bytes(),
            config.as_bytes(),
        ]);
        let fast_key = cache_key(&fast_inputs);
        if let Some(cached) =
            self.cached_artifact_validated(&fast_key, "observer.so", observer_deps_valid)?
        {
            return Ok(cached);
        }
        // Serialize cold builds per cache bucket so concurrent runs reuse one build without overwriting
        let _fast_lock = self.lock_cache_bucket(&fast_key);
        if let Some(cached) =
            self.cached_artifact_validated(&fast_key, "observer.so", observer_deps_valid)?
        {
            return Ok(cached);
        }
        let (preprocessed_digest, depfile) =
            self.preprocess_observer_plugin(tools, &plugin_flags, &prefix_map)?;
        let mut plugin_inputs: Vec<&[u8]> = vec![
            b"observer-plugin-v4",
            flags_key.as_bytes(),
            normalized_prefix.as_bytes(),
            &source,
        ];
        plugin_inputs.extend(component_headers.iter().map(Vec::as_slice));
        plugin_inputs.extend([
            preprocessed_digest.as_slice(),
            compiler_digest.as_slice(),
            compiler_path.as_bytes(),
            tools.cxx_version.as_bytes(),
            config.as_bytes(),
        ]);
        let plugin_key = cache_key(&plugin_inputs);
        let _plugin_lock = self.lock_cache_bucket(&plugin_key);
        if let Some(cached) = self.cached_artifact(&plugin_key, "observer.so")? {
            if let Ok(Some(fast_stored)) =
                self.store_fast_artifact(&fast_key, "observer.so", &cached)
            {
                write_observer_deps(&fast_stored, depfile.path(), self.directory);
            }
            return Ok(cached);
        }
        self.compile_observer_plugin(
            tools,
            plugin_flags,
            prefix_map,
            &plugin_key,
            &fast_key,
            depfile.path(),
        )
    }
}
