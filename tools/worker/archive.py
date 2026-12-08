# Write a bounded newc archive for the worker guest

import os
import stat
import subprocess
from pathlib import Path

from .common import ROOT, command


class Archive:
    def __init__(self, stream, allowed_roots, capture=None):
        self.allowed_roots = [Path(root).resolve() for root in allowed_roots]
        self.stream = stream
        self.names = set()
        self.capture = capture or {}
        self.captured = {}
        self.ino = 0

    def entry(self, name, mode, data=b"", size=None, major=0, minor=0):
        # Later entries cannot replace a name already written to the archive
        if name in self.names:
            return
        self.names.add(name)
        self.ino += 1
        encoded = name.encode() + b"\0"
        size = len(data) if size is None else size
        if not 0 <= size <= 0xFFFFFFFF or len(encoded) > 0xFFFFFFFF:
            raise RuntimeError("Guest archive entry exceeds newc cpio 32-bit header limit")
        # Linux reads the archive header and each name on a four-byte boundary
        fields = (self.ino, mode, 0, 0, 1, 0, size, 0, 0, major, minor, len(encoded), 0)
        header = b"070701" + b"".join(f"{value:08x}".encode() for value in fields)
        self.stream.write(header + encoded)
        self.stream.write(b"\0" * (-(len(header) + len(encoded)) % 4))
        if hasattr(data, "read"):
            written = 0
            for chunk in iter(lambda: data.read(1024 * 1024), b""):
                written += len(chunk)
                if written > size:
                    raise RuntimeError("Guest input changed while reading")
                self.stream.write(chunk)
            if written != size:
                raise RuntimeError("Guest input changed while reading")
        else:
            self.stream.write(data)
        self.stream.write(b"\0" * (-size % 4))

    def parents(self, target):
        for parent in reversed(Path(target).parents):
            if str(parent) != ".":
                self.entry(str(parent), stat.S_IFDIR | 0o755)

    def include_file(self, source, target):
        if target in self.names:
            return
        if not source.is_file():
            raise RuntimeError(f"Missing required toolchain file: {source}")
        mode = 0o755 if os.access(source, os.X_OK) else 0o644
        with source.open("rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise RuntimeError("Guest input is not a regular file")
            if target in self.capture:
                if not 0 < info.st_size <= self.capture[target]:
                    raise RuntimeError("Guest identity input exceeds its limit")
                data = stream.read(info.st_size + 1)
                if len(data) != info.st_size:
                    raise RuntimeError("Guest identity input changed while reading")
                self.entry(target, stat.S_IFREG | mode, data)
                self.captured[target] = data
            else:
                self.entry(target, stat.S_IFREG | mode, stream, info.st_size)

    def include(self, source, target=None):
        source = Path(source)
        resolved = source.resolve(strict=True)
        # A linked input must still resolve within a trusted host directory
        if not any(resolved == root or resolved.is_relative_to(root) for root in self.allowed_roots):
            raise RuntimeError("Guest input resolves outside trusted roots")
        target = target or str(source).lstrip("/")
        self.parents(target)
        if source.is_dir():
            self.entry(target, stat.S_IFDIR | 0o755)
            for child in sorted(source.iterdir()):
                self.include(child, target + "/" + child.name)
        else:
            self.include_file(source, target)

    def dependencies(self, binary, library_path=None):
        if library_path is None:
            output = command("/usr/bin/ldd", str(binary))
        else:
            env = {"PATH": "/usr/bin:/bin", "LANG": "C", "LD_LIBRARY_PATH": library_path}
            output = subprocess.run(["/usr/bin/ldd", str(binary)], cwd=ROOT, env=env,
                                    check=True, text=True, capture_output=True, timeout=15).stdout
        if "not found" in output:
            raise RuntimeError("A guest tool has missing runtime libraries")
        for word in output.split():
            if word.startswith(("/usr/lib/", "/usr/lib64/", "/lib64/")) and Path(word).is_file():
                self.include(word)

    def finish(self):
        self.entry("TRAILER!!!", 0)

