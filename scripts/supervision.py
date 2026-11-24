"""Bounded Windows process supervision; never retry business/model requests."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4


def signature(root, settings_file):
    root = Path(root)
    names = {"pyproject.toml", "uv.lock", "alembic.ini"}
    for folder in ("src/research_ledger", "migrations", "scripts"):
        for path in (root / folder).rglob("*"):
            if (
                path.is_file()
                and "__pycache__" not in path.parts
                and path.suffix in {".py", ".ps1", ".js", ".css", ".html", ".svg", ".mako"}
            ):
                names.add(path.relative_to(root).as_posix())
    fingerprint = hashlib.sha256()
    for name in sorted(names):
        fingerprint.update(name.encode())
        fingerprint.update(hashlib.sha256((root / name).read_bytes()).digest())
    config = Path(settings_file) if settings_file else root / ".env"
    fingerprint.update(config.read_bytes() if config.exists() else b"no-private-file")
    # Includes inherited configuration without writing its values to logs or control files.
    environment = {k: v for k, v in os.environ.items() if k.startswith("LEDGER_")}
    fingerprint.update(json.dumps(environment, sort_keys=True).encode())
    return fingerprint.hexdigest()


def save(path, value):
    temporary = path.with_name(path.name + "." + uuid4().hex + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary, path)


def enable(root, instance, settings_file):
    value = {
        "generation": uuid4().hex,
        "enabled": True,
        "signature": signature(root, settings_file),
        "created_at": datetime.now(UTC).isoformat(),
        "attempts": 0,
        "blocked": False,
    }
    save(Path(instance) / "supervision-control.json", value)
    return value


def run(root, instance, settings_file):
    """Child commands own the existing instance lock; stale generations cannot restart."""
    root, instance = Path(root), Path(instance)
    generation = json.loads((instance / "supervision-control.json").read_text("utf-8"))["generation"]
    shell = shutil.which("pwsh") or shutil.which("powershell")
    if not shell or sys.platform != "win32":
        raise ValueError("windows_supervisor_required")
    command = [
        shell,
        "-NoProfile",
        "-NonInteractive",
        "-File",
        str(root / "scripts/supervision-tick.ps1"),
        "-RuntimeDirectory",
        str(instance),
        "-Generation",
        generation,
    ]
    if settings_file:
        command += ["-SettingsFile", settings_file]
    while True:
        control = json.loads((instance / "supervision-control.json").read_text("utf-8-sig"))
        if not control.get("enabled") or control.get("generation") != generation:
            return
        try:
            result = subprocess.run(
                command, cwd=root, capture_output=True, timeout=60, creationflags=subprocess.CREATE_NO_WINDOW
            )
            # Keep diagnostics free of configuration and command output.
            print(
                json.dumps({"at": datetime.now(UTC).isoformat(), "tick_exit": result.returncode}), flush=True
            )
        except subprocess.TimeoutExpired:
            print(
                json.dumps({"at": datetime.now(UTC).isoformat(), "status": "observation_timeout"}), flush=True
            )
        time.sleep(10)
