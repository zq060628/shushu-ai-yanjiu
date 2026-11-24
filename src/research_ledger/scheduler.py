"""Fair polling across queue adapters; adapters retain claim/lease and recovery ownership."""

from typing import Protocol


class QueueRunner(Protocol):
    def run_once(self) -> str | None: ...


class FairScheduler:
    """Process at most one job per poll, rotating priority even after an exception.

    This is fairness between queues in one worker, not preemption or per-project
    fairness. An in-flight job finishes under its existing runner's safeguards.
    """

    def __init__(self, *runners: QueueRunner):
        if not runners:
            raise ValueError("At least one queue runner is required")
        self._runners = runners
        self._next = 0

    def run_once(self) -> str | None:
        for _ in self._runners:
            index = self._next
            self._next = (index + 1) % len(self._runners)
            processed = self._runners[index].run_once()
            if processed is not None:
                return processed
        return None
