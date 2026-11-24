"""Local readiness observation. Never restart services or submit business requests."""

import hashlib
import json
import os
import time
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx

CHECKS = {"database", "schema", "worker", "snapshots", "model_config", "source_config"}
WARNINGS = {"queue_wait_exceeded", "task_progress_overdue"}
VALUES = {
    "ok",
    "unavailable",
    "unchecked",
    "readable",
    "mismatch",
    "missing",
    "clock_skew",
    "stale",
    "stopped",
    "invalid",
}


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def summarize(records, *, interval=60, required_seconds=72 * 3600):
    """Recompute from observations; long gaps and clock jumps break continuity."""
    previous = None
    continuous = 0.0
    failures = gaps = 0
    for row in records:
        valid = row["state"] == "healthy"
        if previous:
            elapsed = row["elapsed_seconds"] - previous["elapsed_seconds"]
            wall = (
                datetime.fromisoformat(row["at"]) - datetime.fromisoformat(previous["at"])
            ).total_seconds()
            gap = (
                row.get("deployment_signature") != previous.get("deployment_signature")
                or elapsed <= 0
                or wall <= 0
                or max(elapsed, wall) > interval * 2 + 10
                or abs(elapsed - wall) > 10
            )
            gaps += int(gap)
            continuous = (
                continuous + min(elapsed, wall)
                if valid and previous["state"] == "healthy" and not gap
                else 0.0
            )
        if not valid:
            failures += 1
            continuous = 0.0
        previous = row
    return {
        "samples": len(records),
        "unhealthy_samples": failures,
        "continuity_breaks": gaps,
        "continuous_healthy_seconds": round(continuous, 3),
        "required_seconds": required_seconds,
        "duration_requirement_met": continuous >= required_seconds,
        "scientific_or_provider_validation": False,
    }


def verify(path):
    records = []
    previous = "0" * 64
    with Path(path).open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            claimed = row.pop("sha256")
            if (
                row["sequence"] != len(records) + 1
                or row["previous_sha256"] != previous
                or digest(row) != claimed
            ):
                raise ValueError("observation_integrity_failed")
            records.append(row)
            previous = claimed
    return records, previous


def probe(client, url):
    try:
        with client.stream("GET", url + "/health/ready") as response:
            body = bytearray()
            for chunk in response.iter_bytes():
                body.extend(chunk)
                if len(body) > 16384:
                    return {"state": "unavailable", "reason": "response_too_large"}
            value = json.loads(body)
            raw_warnings = value.get("warnings", [])
            if not isinstance(raw_warnings, list) or not all(isinstance(v, str) for v in raw_warnings):
                return {"state": "unavailable", "reason": "response_format_invalid"}
            checks = {
                k: v if isinstance(v, str) and v in VALUES else "unknown"
                for k, v in value.get("checks", {}).items()
                if k in CHECKS
            }
            warnings = sorted(set(raw_warnings) & WARNINGS)
            healthy = (
                response.status_code == 200
                and value.get("status") == "ready"
                and set(checks) == CHECKS
                and all(v == "ok" for v in checks.values())
                and not raw_warnings
            )
            return {
                "state": "healthy" if healthy else "attention",
                "http_status": response.status_code,
                "checks": checks,
                "warnings": warnings,
                "unrecognized_warning_count": sum(v not in WARNINGS for v in raw_warnings),
            }
    except (httpx.HTTPError, ValueError, TypeError, AttributeError):
        return {"state": "unavailable", "reason": "readiness_request_failed"}


def run(settings, instance, signature, *, signature_reader, interval=60):
    host = {"0.0.0.0": "127.0.0.1", "::": "::1", "localhost": "127.0.0.1"}.get(settings.host, settings.host)
    if host not in {"127.0.0.1", "::1"}:
        raise ValueError("local_observation_binding_required")
    url = f"http://{'[' + host + ']' if ':' in host else host}:{settings.port}"
    folder = Path(instance)
    path = folder / ("observation-" + uuid4().hex + ".jsonl")
    records = []
    previous = "0" * 64
    started = time.monotonic()
    with (
        path.open("x", encoding="utf-8") as stream,
        httpx.Client(timeout=5, trust_env=False, follow_redirects=False) as client,
    ):
        while True:
            current_signature = signature_reader()
            row = {
                "sequence": len(records) + 1,
                "at": datetime.now(UTC).isoformat(),
                "elapsed_seconds": round(time.monotonic() - started, 3),
                "deployment_signature": current_signature,
                "previous_sha256": previous,
                **probe(client, url),
            }
            if current_signature != signature:
                row.update(state="attention", reason="deployment_changed")
            sha = digest(row)
            stream.write(json.dumps({**row, "sha256": sha}, sort_keys=True) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
            records.append(row)
            summary = summarize(records, interval=interval)
            alert = (
                row["state"] != "healthy"
                or summary["continuity_breaks"]
                > summarize(records[:-1], interval=interval)["continuity_breaks"]
            )
            state = {
                "journal": path.name,
                "last_sha256": sha,
                "at": row["at"],
                "state": row["state"],
                "alert": alert,
                "observation_finished": summary["duration_requirement_met"] or len(records) >= 20161,
                **summary,
            }
            temporary = folder / ("observation-status-" + uuid4().hex + ".tmp")
            temporary.write_text(json.dumps(state, indent=2), encoding="utf-8")
            os.replace(temporary, folder / "observation-status.json")
            if alert or not records[:-1] or records[-2]["state"] != row["state"]:
                print(json.dumps({"at": row["at"], "state": row["state"], "alert": alert}), flush=True)
            previous = sha
            if summary["duration_requirement_met"] or len(records) >= 20161:
                print(
                    json.dumps(
                        {
                            "at": row["at"],
                            "observation_finished": True,
                            "duration_requirement_met": summary["duration_requirement_met"],
                        }
                    ),
                    flush=True,
                )
                return
            time.sleep(interval)


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--journal", required=True)
    args = parser.parse_args()
    try:
        records, sha = verify(args.journal)
        if not records:
            raise ValueError("empty_observation_journal")
        status = json.loads((Path(args.journal).parent / "observation-status.json").read_text("utf-8"))
        if status["journal"] == Path(args.journal).name and (
            status["last_sha256"] != sha or status["samples"] != len(records)
        ):
            raise ValueError("observation_tail_not_verified")
        print(
            json.dumps(
                {
                    **summarize(records),
                    "journal_sha256": sha,
                    "last_observation_age_seconds": round(
                        (datetime.now(UTC) - datetime.fromisoformat(records[-1]["at"])).total_seconds(), 3
                    ),
                    "observer_process_checked": False,
                }
            )
        )
    except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError):
        parser.exit(
            1,
            "Observation report invalid or incomplete; inspect the instance without restarting business tasks.\n",
        )
