# Build and stage a candidate worker without activating it

import fcntl
import json
import os
import shlex
import shutil
import subprocess
from pathlib import Path

from .common import (
    ASSETS,
    CACHE,
    LINKER_AUDIT_SOURCES,
    PARSER_ASSETS,
    PROCESS_OWNER_SOURCES,
    RECIPE,
    ROOT,
    TSAN_TARGET,
    candidate_id,
    command,
    digest,
)
from .guest import PROVIDER_SOURCE, package_guest
from .toolchain import (
    observer_toolchain,
    ordinary_std_libraries,
    prepare_tsan_std,
    qualified_clang,
    qualified_opt,
    worker_bun_version,
    worker_profiles,
)


class WorkerBusyError(RuntimeError):
    pass


class WorkerDiskLowError(RuntimeError):
    pass


def check_space(cache):
    volume = os.statvfs(cache)
    if volume.f_bavail * volume.f_frsize < 5 * 1024**3:
        raise WorkerDiskLowError("At least 5 GiB of free space is required to prepare the worker")


def worker_lock(cache):
    lock = (cache / "capacity.lock").open("a+b")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as error:
        lock.close()
        raise WorkerBusyError("The KVM worker is busy; wait for its capture or setup to finish") from error
    return lock


def regular_project_file(path):
    return path.is_file() and not any(
        part.is_symlink() for part in (path, *path.parents) if part != ROOT and part.is_relative_to(ROOT)
    )


def source_hashes(metafile):
    inputs = list(json.loads(metafile.read_text())["inputs"])
    inputs.extend([*ASSETS, *PARSER_ASSETS, *LINKER_AUDIT_SOURCES, *PROCESS_OWNER_SOURCES,
                   "tools/worker/guest-init.sh"])
    hashes = {}
    for relative in sorted(set(inputs)):
        path = ROOT / relative
        audit_path = relative in LINKER_AUDIT_SOURCES or relative in PROCESS_OWNER_SOURCES
        if audit_path and not regular_project_file(path):
            raise RuntimeError("Linker audit sources must be regular project files")
        source = path.resolve(strict=True)
        if not source.is_relative_to(ROOT):
            raise RuntimeError("Guest build includes a source outside the project")
        hashes[relative] = digest(source)
    return hashes


def build_bundle(bundle, metafile):
    args = ["/usr/bin/bun", "--no-install", "build", "tools/capture/guest.ts", "--target=bun", f"--outfile={bundle}", f"--metafile={metafile}"]
    subprocess.run(args, cwd=ROOT, check=True)
    return source_hashes(metafile)


def staging_directory(job_id):
    base = CACHE / "staging"
    if base.is_symlink():
        raise RuntimeError("The worker staging directory cannot be a symlink")
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    staging = base / job_id
    staging.mkdir(mode=0o700)
    return staging


def build_observer(staging):
    if command("/usr/bin/llvm-config", "--version") != "23.1.5":
        raise RuntimeError("The compiler observer requires LLVM 23.1.5")
    if not qualified_clang(command("/usr/bin/clang++", "--version")):
        raise RuntimeError("The compiler observer requires Clang++ 23.1.5")
    if not qualified_opt(command("/usr/bin/opt", "--version")):
        raise RuntimeError("The compiler observer requires opt LLVM 23.1.5")
    # Do not pass --ldflags/--libs: static LLVM archives linked into observer.so duplicate cl::opt globals in opt
    flags = shlex.split(command("/usr/bin/llvm-config", "--cxxflags"))
    observer = staging / "observer.so"
    subprocess.run(["/usr/bin/clang++", "-fPIC", "-shared", str(ROOT / "tools/capture/llvm-observer/pass.cpp"),
                    "-o", str(observer), *flags], cwd=ROOT, check=True, timeout=90)
    probe = staging / ".observer-probe.ll"
    probe.write_text("", encoding="utf-8")
    try:
        # LD_BIND_NOW=1 forces eager PLT resolution so any symbol missing from opt fails here.
        probe_env = dict(os.environ)
        probe_env["LD_BIND_NOW"] = "1"
        subprocess.run(["/usr/bin/opt", "-load-pass-plugin", str(observer), "-passes=no-op-module",
                        "-disable-output", str(probe)], cwd=ROOT, env=probe_env, check=True, timeout=30)
    finally:
        probe.unlink(missing_ok=True)
    return observer


def build_linker_audit(staging):
    target = staging / "linker-audit-target"
    subprocess.run(["/usr/bin/cargo", "build", "--locked", "--profile", "worker-audit", "--manifest-path",
                    str(ROOT / "Cargo.toml"), "--bin", "wl-linker-audit", "--target-dir", str(target), "--offline"],
                   cwd=ROOT, check=True, timeout=300)
    binary = target / "worker-audit/wl-linker-audit"
    if binary.is_symlink() or not binary.is_file() or not os.access(binary, os.X_OK):
        raise RuntimeError("The linker audit build did not produce an executable")
    return binary


def build_process_owner(staging):
    binary = staging / "wl-process-owner"
    sources = [str(ROOT / path) for path in PROCESS_OWNER_SOURCES if path.endswith(".c")]
    subprocess.run(["/usr/bin/clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-fPIE",
                    "-fstack-protector-strong", "-D_FORTIFY_SOURCE=2", "-pie", "-Wl,-z,relro,-z,now,-z,noexecstack",
                    *sources, "-o", str(binary)], cwd=ROOT, check=True, timeout=90)
    if binary.is_symlink() or not binary.is_file() or not os.access(binary, os.X_OK):
        raise RuntimeError("The process owner build did not produce an executable")
    return binary


def build_rust_mutex_driver(staging, sysroot):
    if sysroot is None:
        return None
    metadata = sysroot / "lib/rustlib" / TSAN_TARGET / "lib"
    if not any(path.is_file() for path in metadata.glob("librustc_interface-*.rmeta")):
        return None
    output = staging / "rust-mutex-sites"
    library_path = f"{sysroot / 'lib'}:{metadata}:/usr/lib"
    env = {"PATH": "/usr/bin:/bin", "HOME": str(Path.home()), "TMPDIR": str(staging),
           "LANG": "C", "LD_LIBRARY_PATH": library_path}
    subprocess.run([str(sysroot / "bin/rustc"), "--edition=2024", "-Dwarnings", "-C", "prefer-dynamic",
                    f"-Lnative={sysroot / 'lib'}", str(ROOT / "tools/capture/llvm-observer/rust/mutex-sites.rs"),
                    "-o", str(output)], cwd=ROOT, env=env, check=True, timeout=90)
    return output


def build_candidate(staging, kernel, nightly, gcc_dir, profiles):
    bun_version = worker_bun_version()
    work = staging / "work"
    candidate = staging / "candidate"
    work.mkdir(mode=0o700)
    candidate.mkdir(mode=0o700)
    bundle, metafile = work / "guest.js", work / "metafile.json"
    # The recipe identity is checked again after packaging finishes
    recipe = digest(RECIPE)
    hashes = build_bundle(bundle, metafile)
    observer = build_observer(work)
    linker_audit = build_linker_audit(work)
    process_owner = build_process_owner(work)
    resolver = build_rust_mutex_driver(work, nightly)
    ordinary = ordinary_std_libraries(nightly) if nightly is not None else []
    stdlibs = prepare_tsan_std(work, nightly) if nightly is not None and "observe-tsan" in profiles else []
    image = candidate / "guest.cpio.gz"
    audit_sha256 = digest(linker_audit)
    linker_sha256 = digest(Path("/usr/bin/ld.lld"))
    platform = package_guest(image, bundle, observer, gcc_dir, nightly, stdlibs, profiles, resolver, process_owner, linker_audit)
    if not isinstance(platform, dict) or platform.get("processEffectsSha256") != hashes.get(PROVIDER_SOURCE):
        raise RuntimeError("The guest provider summary changed while packaging")
    shutil.copyfile(kernel, candidate / "kernel")
    manifest = {
        "format": 2, "kernelSha256": digest(candidate / "kernel"), "imageSha256": digest(image),
        "sources": hashes, "stdlib": {path.name: digest(path) for path in stdlibs},
        "observeStdlib": {path.name: digest(path) for path in ordinary}, "profiles": profiles,
        "languages": ["c", "rust"] if nightly is not None else ["c"], "recipeSha256": recipe,
        "linkerAuditSha256": audit_sha256, "linkerSha256": linker_sha256,
        "platform": platform,
        "rustMutexResolver": resolver is not None,
        "cc": command("/usr/bin/clang", "--version").splitlines()[0],
        "rustc": command(str(nightly / "bin/rustc"), "--version") if nightly is not None else "unavailable",
        "bun": bun_version,
    }
    (candidate / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    identity = candidate_id(candidate)
    for path in candidate.iterdir():
        path.chmod(0o400)
    shutil.rmtree(work)
    return identity


def guest_kernel(candidates):
    # A newer installed kernel can boot the guest after a host package update
    for path in candidates:
        if path.is_file() and os.access(path, os.R_OK):
            return path
    raise RuntimeError("No readable guest kernel image is available")


def main(job_id, requested_profile="observe", requested_languages="auto"):
    if os.uname().machine != "x86_64" or not os.access("/dev/kvm", os.R_OK | os.W_OK):
        raise RuntimeError("A usable x86-64 /dev/kvm is required")
    kernel = guest_kernel((Path("/usr/lib/modules") / os.uname().release / "vmlinuz", Path("/boot/vmlinuz-linux")))
    if not qualified_clang(command("/usr/bin/clang", "--version")):
        raise RuntimeError("The observer worker profile requires Clang 23.1.5")
    worker_bun_version()
    nightly = None
    if requested_languages != "c":
        try:
            nightly = observer_toolchain()
        except (OSError, subprocess.SubprocessError, RuntimeError) as error:
            if requested_languages == "mixed":
                raise RuntimeError("The mixed-language worker requires the pinned Rust toolchain") from error
    runtime = Path("/usr/lib/clang/23/lib/x86_64-pc-linux-gnu/libclang_rt.tsan.a")
    profiles = worker_profiles(nightly, runtime, Path("/usr/bin/llvm-symbolizer"), requested_profile)
    gcc_dir = Path(command("/usr/bin/gcc", "-print-libgcc-file-name")).parent
    CACHE.mkdir(mode=0o700, parents=True, exist_ok=True)
    check_space(CACHE)
    # Setup and capture share the same lock across application restarts
    with worker_lock(CACHE):
        staging = staging_directory(job_id)
        complete = False
        try:
            print(f"WITNESS_STAGE {job_id}", flush=True)
            identity = build_candidate(staging, kernel, nightly, gcc_dir, profiles)
            complete = True
            print(f"WITNESS_CANDIDATE {identity}", flush=True)
        finally:
            # An incomplete build cannot be offered for activation
            if not complete:
                shutil.rmtree(staging)


def termination_signal(signum, _frame):
    raise SystemExit(128 + signum)

