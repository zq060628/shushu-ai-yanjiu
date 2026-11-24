"""Cooperative CLI shutdown: signal handlers never interrupt a transport/commit."""

import signal
import time


class WorkerStopRequested(Exception):
    def __init__(self):
        super().__init__("worker_shutdown_requested")


class WorkerShutdown:
    def __init__(self):
        self.requested = False
        self._previous = {}

    def request(self, *_):
        # Only assignment in the signal handler: no DB, I/O or Event locks.
        self.requested = True

    def __enter__(self):
        for name in (signal.SIGTERM, signal.SIGINT):
            self._previous[name] = signal.signal(name, self.request)
        return self

    def __exit__(self, *_):
        for name, previous in self._previous.items():
            signal.signal(name, previous)

    def wait(self, seconds):
        deadline = time.monotonic() + seconds
        while not self.requested:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            time.sleep(min(0.1, remaining))
