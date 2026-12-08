# Own the KVM wrapper until its whole process group has stopped

import contextlib
import ctypes
import errno
import os
import selectors
import signal
import sys
import time


def parent_death_signal(parent):
    # Keep the worker from surviving an unexpected supervisor exit
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "Could not set the parent death signal")
    if os.getppid() != parent:
        os._exit(126)


def signal_group(pid, requested):
    with contextlib.suppress(ProcessLookupError):
        os.killpg(pid, requested)


def start_child(command):
    error_reader, error_writer = os.pipe2(os.O_CLOEXEC)
    try:
        parent = os.getpid()
        pid = os.fork()
    except BaseException:
        os.close(error_reader)
        os.close(error_writer)
        raise
    if pid == 0:
        os.close(error_reader)
        try:
            os.setsid()
            parent_death_signal(parent)
            null_fd = os.open(os.devnull, os.O_RDONLY)
            if null_fd != 0:
                os.dup2(null_fd, 0)
                os.close(null_fd)
            for name in ("SIGPIPE", "SIGXFSZ"):
                if hasattr(signal, name):
                    signal.signal(getattr(signal, name), signal.SIG_DFL)
            os.execvpe(command[0], command, os.environ)
        except BaseException:
            with contextlib.suppress(OSError):
                os.write(error_writer, b"E")
            os._exit(126)
    os.close(error_writer)
    try:
        failed = os.read(error_reader, 1)
    finally:
        os.close(error_reader)
    if failed:
        os.waitpid(pid, 0)
        print("Could not start the worker", file=sys.stderr)
        return None
    return pid


def supervise(command):
    # A waitable child keeps its process-group identity reserved until cleanup
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    pid = start_child(command)
    if pid is None:
        return 126
    selector = selectors.DefaultSelector()
    selector.register(sys.stdin.fileno(), selectors.EVENT_READ)
    cutoff = None
    try:
        while True:
            # WNOWAIT keeps the process-group number reserved through the final signal
            if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
                break
            if cutoff is not None and time.monotonic() >= cutoff:
                signal_group(pid, signal.SIGKILL)
                cutoff = None
            for key, _ in selector.select(0.05):
                control = os.read(key.fd, 64)
                if not control:
                    # The parent is gone, so no result can be delivered
                    signal_group(pid, signal.SIGKILL)
                    selector.unregister(key.fd)
                elif cutoff is None:
                    # Timeout forwards TERM to QEMU before the forced cutoff
                    with contextlib.suppress(ProcessLookupError):
                        os.kill(pid, signal.SIGTERM)
                    cutoff = time.monotonic() + 2
    finally:
        selector.close()
        # The unreaped leader prevents the kernel from reusing this group number
        signal_group(pid, signal.SIGKILL)
        _, status = os.waitpid(pid, 0)
    exit_status = os.waitstatus_to_exitcode(status)
    return exit_status if exit_status >= 0 else 128 - exit_status


def main():
    if len(sys.argv) < 3 or sys.argv[1] != "--":
        return 126
    return supervise(sys.argv[2:])


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except OSError as error:
        if error.errno != errno.EPIPE:
            print(f"Worker supervision failed: {error}", file=sys.stderr)
        raise SystemExit(125) from None
