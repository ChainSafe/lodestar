"""Client of ../random_stf_server.zig, Lodestar's native state transition as a process."""

import os
import resource
import signal
import subprocess
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SERVER = os.environ.get("RANDOM_STF_SERVER", ROOT / "zig-out/bin/random_stf_server")
TIMEOUT = 120  # seconds for one call, normal ones take less than one
MEMORY = 4 << 30  # bytes, so that a loop that allocates without end does not take the machine down


class Rejected(Exception):
    """Lodestar returned an error that makes the block or the slots invalid."""


class Crashed(Exception):
    """The process died or gave no answer, the text is its output."""


class Lodestar:
    def __init__(self):
        self.output = tempfile.TemporaryFile()
        pipe = subprocess.PIPE
        self.process = subprocess.Popen([SERVER], stdin=pipe, stdout=pipe, stderr=self.output)
        if hasattr(resource, "prlimit"):
            resource.prlimit(self.process.pid, resource.RLIMIT_AS, (MEMORY, MEMORY))

    def close(self):
        self.process.kill()
        self.process.communicate()

    def call(self, command, payload=b""):
        start = time.monotonic()
        # The handler of this signal prints where the process is now
        timer = threading.Timer(TIMEOUT, self.process.send_signal, [signal.SIGSEGV])
        timer.start()
        try:
            self.process.stdin.write(f"{command} {len(payload)}\n".encode() + payload)
            self.process.stdin.flush()
        except BrokenPipeError:
            pass
        status, size = self.process.stdout.readline().split() or (None, 0)
        answer = self.process.stdout.read(int(size))
        timer.cancel()
        if status is None or len(answer) < int(size):
            self.process.wait()
            self.output.seek(0)
            output = self.output.read().decode(errors="replace")
            late = time.monotonic() - start >= TIMEOUT
            raise Crashed(f"no answer after {TIMEOUT} s, stopped here:\n{output}" if late else output)
        if status != b"ok":
            raise Rejected(answer.decode())
        return answer
