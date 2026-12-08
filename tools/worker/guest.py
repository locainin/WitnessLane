# Assemble the isolated guest image

import contextlib
import gzip
import hashlib
import os
import stat
import struct
import subprocess
from pathlib import Path

from .archive import Archive
from .common import ASSETS, PARSER_ASSETS, ROOT, TSAN_TARGET, command
from .toolchain import ordinary_runtime_files

LIBC_IMAGE_PATH = "usr/lib/libc.so.6"
LOADER_NAME = "ld-linux-x86-64.so.2"
LOADER_IMAGE_PATHS = tuple(directory + "/" + LOADER_NAME for directory in ("usr/lib", "usr/lib64", "lib64"))
PROVIDER_SOURCE = "tools/capture/llvm-observer/process-provider-effects.json"
PROVIDER_IMAGE_PATH = "app/" + PROVIDER_SOURCE


def elf_build_id(data):
    # Read GNU notes from the same ELF bytes that enter the image
    try:
        header = struct.unpack_from("<16sHHIQQQIHHHHHH", data)
        ident, kind, machine, version, phoff, ehsize, phsize, phnum = (
            header[0], header[1], header[2], header[3], header[5], header[8], header[9], header[10])
        if (ident[:7] != b"\x7fELF\x02\x01\x01" or kind != 3 or machine != 62 or version != 1 or
                ehsize != 64 or phsize != 56 or not 0 < phnum <= 1024 or phoff + phsize * phnum > len(data)):
            raise ValueError("Invalid ELF header")
        found = []
        for index in range(phnum):
            segment = struct.unpack_from("<IIQQQQQQ", data, phoff + index * phsize)
            if segment[0] != 4:
                continue
            offset, size, align = segment[2], segment[5], 8 if segment[7] == 8 else 4
            if offset + size > len(data):
                raise ValueError("Invalid ELF note range")
            pos = 0
            while pos < size:
                if pos + 12 > size:
                    raise ValueError("Invalid ELF note header")
                namesz, descsz, note_type = struct.unpack_from("<III", data, offset + pos)
                start = pos + 12
                desc = (start + namesz + align - 1) // align * align
                next_pos = (desc + descsz + align - 1) // align * align
                if desc > size or next_pos > size:
                    raise ValueError("Invalid ELF note length")
                if note_type == 3 and data[offset + start:offset + start + namesz] == b"GNU\0":
                    if not 16 <= descsz <= 64:
                        raise ValueError("Invalid GNU build ID")
                    found.append(data[offset + desc:offset + desc + descsz].hex())
                pos = next_pos
        if len(found) != 1:
            raise ValueError("Missing or ambiguous GNU build ID")
        return found[0]
    except (struct.error, ValueError) as error:
        raise RuntimeError("Guest ELF identity is invalid") from error


def platform_identity(captured):
    libc = captured.get(LIBC_IMAGE_PATH)
    loader = captured.get(LOADER_IMAGE_PATHS[0])
    provider = captured.get(PROVIDER_IMAGE_PATH)
    if not libc or not loader or not provider:
        raise RuntimeError("Guest platform identity inputs are missing")
    if any(captured.get(path) != loader for path in LOADER_IMAGE_PATHS[1:]):
        raise RuntimeError("Guest loader paths do not match")
    return {"libcSha256": hashlib.sha256(libc).hexdigest(), "libcBuildId": elf_build_id(libc),
            "loaderSha256": hashlib.sha256(loader).hexdigest(), "loaderBuildId": elf_build_id(loader),
            "processEffectsSha256": hashlib.sha256(provider).hexdigest()}


def package_devices(archive):
    for name in ("bin", "usr", "usr/bin", "usr/lib", "lib64", "dev", "tmp", "work", "proc", "sys", "sys/fs",
                 "sys/fs/cgroup", "opt", "app", "root"):
        mode = 0o1777 if name == "tmp" else 0o700 if name == "root" else 0o777 if name == "work" else 0o755
        archive.entry(name, stat.S_IFDIR | mode)
    # Only the small device set needed by the guest is present
    archive.entry("lib", stat.S_IFLNK | 0o777, b"usr/lib")
    archive.entry("usr/lib64", stat.S_IFLNK | 0o777, b"lib")
    for name, major, minor in (("console", 5, 1), ("null", 1, 3), ("ttyS0", 4, 64), ("urandom", 1, 9), ("zero", 1, 5)):
        mode = 0o600 if name in ("console", "ttyS0") else 0o666
        archive.entry("dev/" + name, stat.S_IFCHR | mode, major=major, minor=minor)


def package_loader(archive):
    # Pin every loader path before dependency discovery can add those entries
    for path in LOADER_IMAGE_PATHS:
        archive.include(Path("/usr/lib") / LOADER_NAME, path)


def gcc_toolchain_entries(directory):
    # Clang needs only the GCC startup objects and runtime for linking
    names = ("crtbegin.o", "crtbeginS.o", "crtend.o", "crtendS.o", "libgcc.a", "libgcc_s.so", "libgcc_eh.a")
    return [directory / name for name in names]


def package_tools(archive, gcc_dir, with_rust):
    binaries = [
        (Path("/usr/lib/initcpio/busybox"), "bin/busybox"),
        *[(Path("/usr/bin") / name, None) for name in ("as", "ld", "ld.lld", "ar", "setpriv", "prlimit", "mount", "bun", "bash", "realpath")],
    ]
    for binary, target in binaries:
        archive.include(binary, target)
        archive.dependencies(binary)
    for name in ("sh", "awk", "cat", "chmod", "chown", "cp", "dirname", "mkdir", "mktemp", "rm", "uname"):
        archive.entry("bin/" + name, stat.S_IFLNK | 0o777, b"busybox")
    archive.entry("usr/bin/cc", stat.S_IFLNK | 0o777, b"clang")
    if with_rust:
        archive.entry("usr/bin/rustc", stat.S_IFLNK | 0o777, b"../../opt/rust-observe/bin/rustc")
    for path in gcc_toolchain_entries(gcc_dir):
        archive.include(path)


def package_headers(archive):
    for name in ("bits", "sys", "gnu", "asm", "asm-generic", "linux"):
        archive.include(Path("/usr/include") / name)
    for source in sorted(Path("/usr/include").glob("*.h")):
        archive.include(source)
    for pattern in ("crt*.o", "Scrt*.o", "libc.so*", "libc_nonshared.a", "libm.so*", "libmvec.so*", "libmvec_nonshared.a", "libdl.so*", "libpthread.so*", "librt.so*", "libutil.so*", "libgcc_s.so*", "libresolv.so*"):
        for source in sorted(Path("/usr/lib").glob(pattern)):
            archive.include(source)
    for name in ("ld-linux-x86-64.so.2", "libdl.a", "libpthread.a", "librt.a", "libutil.a"):
        archive.include(Path("/usr/lib") / name)


def package_compiler(archive):
    for binary in (Path("/usr/bin/clang"), Path("/usr/bin/opt")):
        archive.include(binary)
        archive.dependencies(binary)
    resource = Path(command("/usr/bin/clang", "-print-resource-dir"))
    if resource != Path("/usr/lib/clang/23"):
        raise RuntimeError("The Clang runtime resource directory is unexpected")
    archive.include(resource / "include")
    return resource


def package_rust(archive, sysroot, target, stdlibs):
    archive.include(sysroot / "bin/rustc", target + "/bin/rustc")
    for path in sorted((sysroot / "lib").iterdir()):
        if path.is_file():
            archive.include(path, target + "/lib/" + path.name)
    for path in stdlibs:
        archive.include(path, target + "/lib/rustlib/" + TSAN_TARGET + "/lib/" + path.name)


def package_tsan(archive, resource, sysroot, stdlibs):
    symbolizer = Path("/usr/bin/llvm-symbolizer")
    archive.include(symbolizer)
    archive.dependencies(symbolizer)
    for name in ("libclang_rt.tsan.a", "libclang_rt.tsan.a.syms"):
        archive.include(resource / "lib" / "x86_64-pc-linux-gnu" / name)
    if sysroot is not None:
        # Both profiles use the same compiler binary and driver libraries
        target = "opt/rust-tsan/bin/rustc"
        archive.parents(target)
        archive.entry(target, stat.S_IFLNK | 0o777, b"../../rust-observe/bin/rustc")
        for path in sorted((sysroot / "lib").iterdir()):
            if path.is_file():
                target = "opt/rust-tsan/lib/" + path.name
                archive.parents(target)
                archive.entry(target, stat.S_IFLNK | 0o777, ("../../rust-observe/lib/" + path.name).encode())
        for path in stdlibs:
            archive.include(path, "opt/rust-tsan/lib/rustlib/" + TSAN_TARGET + "/lib/" + path.name)


def package_assets(archive, bundle, observer, resolver=None, nightly=None, process_owner=None, linker_audit=None):
    archive.include(bundle, "app/guest.js")
    archive.include(observer, "app/observer.so")
    archive.dependencies(observer)
    if process_owner is not None:
        archive.include(process_owner, "app/wl-process-owner")
        archive.dependencies(process_owner)
    if linker_audit is not None:
        archive.include(linker_audit, "app/wl-linker-audit")
        archive.dependencies(linker_audit)
    if resolver is not None:
        archive.include(resolver, "app/rust-mutex-sites")
        libraries = f"{nightly / 'lib'}:{nightly / 'lib/rustlib' / TSAN_TARGET / 'lib'}:/usr/lib"
        archive.dependencies(resolver, libraries)
    for path in ASSETS:
        source = ROOT / path
        if source.is_symlink():
            raise RuntimeError("Guest capture assets must be regular project files")
        archive.include(source, "app/" + path)
    for source, target in PARSER_ASSETS.items():
        archive.include(ROOT / source, target)
    # A failed guest setup must stop before the capture entrypoint starts
    init = ROOT / "tools/worker/guest-init.sh"
    if init.is_symlink() or not init.is_file():
        raise RuntimeError("Guest init must be a regular project file")
    archive.entry("init", stat.S_IFREG | 0o755, init.read_bytes())


@contextlib.contextmanager
def open_image_stream(destination):
    if os.access("/usr/bin/zstd", os.X_OK):
        # Standard zstd frames decompress 3-4x faster in Linux initramfs and keep the archive smaller
        process = subprocess.Popen(["/usr/bin/zstd", "-1", "-T0", "-q", "-f", "-o", str(destination)],
                                   stdin=subprocess.PIPE)
        try:
            yield process.stdin
            if process.stdin is not None:
                process.stdin.close()
        except BaseException:
            if process.stdin is not None:
                with contextlib.suppress(OSError):
                    process.stdin.close()
            process.kill()
            process.wait()
            raise
        if process.wait() != 0:
            raise RuntimeError("zstd image compression failed")
        return
    with gzip.open(destination, "wb", compresslevel=1) as stream:
        yield stream


def package_guest(destination, bundle, observer, gcc_dir, nightly, stdlibs, profiles, resolver=None, process_owner=None,
                  linker_audit=None):
    if linker_audit is None:
        raise RuntimeError("The linker audit artifact is required")
    if process_owner is None:
        raise RuntimeError("The process owner artifact is required")
    with open_image_stream(destination) as stream:
        archive = Archive(stream, [ROOT, *([nightly] if nightly is not None else []), Path("/usr")],
                          {LIBC_IMAGE_PATH: 64 * 1024 * 1024, PROVIDER_IMAGE_PATH: 1024 * 1024,
                           **dict.fromkeys(LOADER_IMAGE_PATHS, 64 * 1024 * 1024)})
        package_devices(archive)
        package_loader(archive)
        package_tools(archive, gcc_dir, nightly is not None)
        package_headers(archive)
        package_assets(archive, bundle, observer, resolver, nightly, process_owner, linker_audit)
        resource = package_compiler(archive)
        if nightly is not None:
            ordinary = nightly / "lib/rustlib" / TSAN_TARGET / "lib"
            package_rust(archive, nightly, "opt/rust-observe", ordinary_runtime_files(ordinary))
        if "observe-tsan" in profiles:
            package_tsan(archive, resource, nightly, stdlibs)
        archive.finish()
        return platform_identity(archive.captured)

