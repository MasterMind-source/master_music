"""Process-group regression fixture with deterministic orphan reaping on Linux."""

import ctypes
import os
import signal
import sys
import time


def reaper(command):
    # PR_SET_CHILD_SUBREAPER: keep the test's orphans away from the host's PID 1.
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "subreaper setup failed")
    child = os.fork()
    if child == 0:
        os.execvp(command[0], command)
    result = 1
    while True:
        try:
            exited = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOWAIT)
        except ChildProcessError:
            return result
        if exited.si_pid != child:
            # Make the ESRCH wait observable instead of racing immediate reaping.
            time.sleep(0.15)
        pid, status = os.waitpid(exited.si_pid, 0)
        if pid == child:
            result = os.waitstatus_to_exitcode(status)


def leader():
    read_fd, write_fd = os.pipe()
    child = os.fork()
    if child == 0:
        os.close(read_fd)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        with open(os.devnull, "w") as output:
            os.dup2(output.fileno(), 1)
            os.dup2(output.fileno(), 2)
        os.write(write_fd, b"ready")
        os.close(write_fd)
    else:
        os.close(write_fd)
        signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
        os.read(read_fd, 5)
        os.close(read_fd)
        print(child, flush=True)
    while True:
        signal.pause()


if __name__ == "__main__":
    if sys.argv[1] == "reaper":
        sys.exit(reaper(sys.argv[2:]))
    leader()
