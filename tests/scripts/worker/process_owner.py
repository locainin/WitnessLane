# Verifies the host process-owner supervisor cleanly isolates and terminates worker groups.
# Checks: exit status, exec failure, freeze/continue/kill, detached descendants, disconnect, and privilege drop.
# Why: prevents orphaned KVM/QEMU worker processes after cancellations or crashes.

import base64
import errno
import os
import select
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "native/worker"


def environment(values):
    return base64.b64encode(b"".join(f"{k}={v}".encode() + b"\0" for k, v in values.items())).decode()


class Owner:
    def __init__(self, binary, cgroup, prefix, command, values=None, encoded=None):
        control, self.writer = os.pipe()
        self.reader, status = os.pipe()
        self.pending = b""
        args = [str(binary), str(cgroup), str(control), str(status), "--", *prefix, "--target", *command]
        payload = encoded if encoded is not None else environment(values or {"PATH": "/usr/bin:/bin"})
        self.process = subprocess.Popen(
            args, env={"PATH": "/usr/bin:/bin", "WL_OWNER_ENV": payload},
            pass_fds=(control, status), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        os.close(control)
        os.close(status)

    def line(self):
        deadline = time.monotonic() + 5
        while b"\n" not in self.pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.reader], [], [], remaining)[0]:
                raise AssertionError("Timed out waiting for owner status")
            data = os.read(self.reader, 4096)
            if not data:
                raise AssertionError(f"Owner closed status: {self.process.stderr.read().decode()}")
            self.pending += data
        line, self.pending = self.pending.split(b"\n", 1)
        return line.decode()

    def command(self, value):
        os.write(self.writer, value.encode())

    def finish(self):
        self.command("F")
        assert self.line() == "F"
        assert self.process.wait(timeout=5) == 0

    def close(self):
        if self.writer is not None:
            os.close(self.writer)
            self.writer = None
        try:
            self.process.wait(timeout=5)
        finally:
            if self.reader is not None:
                os.close(self.reader)
            self.process.stdout.close()
            self.process.stderr.close()


def state(pid):
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]


def cgroup_event(cgroup, key):
    return dict(line.split() for line in (cgroup / "cgroup.events").read_text().splitlines())[key]


def run_scenario(binary, name):
    with tempfile.TemporaryDirectory(prefix="wl-owner-cgroup-") as directory:
        mount = Path(directory) / "mount"
        mount.mkdir()
        subprocess.run(["mount", "-t", "cgroup2", "-o", "nosuid,nodev,noexec", "cgroup2", str(mount)], check=True)
        cgroup = mount / "owned"
        cgroup.mkdir(mode=0o700)
        try:
            SCENARIOS[name](binary, cgroup)
        finally:
            cgroup.rmdir()
            subprocess.run(["umount", str(mount)], check=True)


def exit_and_exec_error(binary, cgroup):
    owner = Owner(binary, cgroup, [], ["/bin/sh", "-c", "exit 127"])
    try:
        pid = int(owner.line().split()[1])
        assert owner.line() == "X 127 -"
        assert state(pid) == "Z"
        owner.finish()
        assert not Path(f"/proc/{pid}").exists()
    finally:
        owner.close()
    owner = Owner(binary, cgroup, [], ["/no-such-wl-executable"])
    try:
        assert owner.line() == f"E {errno.ENOENT}"
        owner.finish()
        assert cgroup_event(cgroup, "populated") == "0"
    finally:
        owner.close()


def stop_continue_kill(binary, cgroup):
    owner = Owner(binary, cgroup, [], ["/bin/sleep", "30"])
    try:
        pid = int(owner.line().split()[1])
        owner.command("S")
        assert owner.line() == "A S 1" and state(pid) in ("T", "t") and cgroup_event(cgroup, "frozen") == "1"
        owner.command("C")
        assert owner.line() == "A C 1" and cgroup_event(cgroup, "frozen") == "0"
        owner.command("K")
        assert owner.line() == "A K 1" and owner.line() == "X - 9"
        owner.finish()
    finally:
        owner.close()


def detached_and_disconnect(binary, cgroup):
    program = "import subprocess; p=subprocess.Popen(['/bin/sleep','30'],start_new_session=True); print(p.pid,flush=True)"
    owner = Owner(binary, cgroup, [], [sys.executable, "-c", program])
    try:
        owner.line()
        descendant = int(owner.process.stdout.readline())
        assert owner.line() == "X 0 -" and cgroup_event(cgroup, "populated") == "1"
        owner.finish()
        assert cgroup_event(cgroup, "populated") == "0"
        assert not Path(f"/proc/{descendant}").exists() or state(descendant) == "Z"
    finally:
        owner.close()

    owner = Owner(binary, cgroup, [], ["/bin/sleep", "30"])
    try:
        owner.line()
        os.close(owner.writer)
        owner.writer = None
        assert owner.process.wait(timeout=5) != 0 and cgroup_event(cgroup, "populated") == "0"
    finally:
        owner.close()


def cgroup_guards(binary, cgroup):
    owner = Owner(binary, cgroup / "missing", [], ["/bin/true"])
    try:
        assert owner.line().startswith("E ") and owner.process.wait(timeout=5) != 0
    finally:
        owner.close()
    cgroup.chmod(0o777)
    try:
        owner = Owner(binary, cgroup, [], ["/bin/true"])
        try:
            assert owner.line() == f"E {errno.EPERM}" and owner.process.wait(timeout=5) != 0
        finally:
            owner.close()
    finally:
        cgroup.chmod(0o700)


def environment_and_privilege_wrapper(binary, cgroup):
    prefix = ["/usr/bin/prlimit", "--nproc=64:64", "--nofile=128:128", "--core=0:0", "--cpu=30:30", "--",
              "/usr/bin/setpriv", "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all",
              "--reuid=0", "--no-new-privs", "--"]
    program = "import os; from pathlib import Path; print(os.environ.get('OWNER_CHECK',''), 'WL_OWNER_ENV' in os.environ, flush=True); print(Path('/proc/self/status').read_text(), flush=True); raise SystemExit(127)"
    owner = Owner(binary, cgroup, prefix, [sys.executable, "-c", program], {"PATH": "/usr/bin:/bin", "OWNER_CHECK": "present"})
    try:
        owner.line()
        assert owner.line() == "X 127 -"
        text = owner.process.stdout.read().decode()
        assert "present False" in text and "CapEff:\t0000000000000000" in text and "NoNewPrivs:\t1" in text
        owner.finish()
    finally:
        owner.close()


SCENARIOS = {
    "exit_and_exec_error": exit_and_exec_error,
    "stop_continue_kill": stop_continue_kill,
    "detached_and_disconnect": detached_and_disconnect,
    "cgroup_guards": cgroup_guards,
    "environment_and_privilege_wrapper": environment_and_privilege_wrapper,
}


class ProcessOwnerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory(prefix="wl-owner-build-")
        cls.binary = Path(cls.temporary.name) / "wl-process-owner"
        subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
                        str(SOURCE / "process-owner.c"), str(SOURCE / "process-owner-launch.c"), "-o", str(cls.binary)], check=True)

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def test_kernel_contract(self):
        for scenario in SCENARIOS:
            with self.subTest(scenario=scenario):
                result = subprocess.run(["unshare", "-UrCnm", sys.executable, __file__, "--scenario", str(self.binary), scenario],
                                        check=False, timeout=20, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), f"scenario {scenario} passed")


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--scenario":
        run_scenario(Path(sys.argv[2]), sys.argv[3])
        print(f"scenario {sys.argv[3]} passed")
    else:
        unittest.main()
