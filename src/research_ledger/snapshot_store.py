"""Publish content-addressed source bytes without exposing a partial snapshot."""

import hashlib
import os
import re
from pathlib import Path
from uuid import uuid4

PENDING_SNAPSHOT = re.compile(r"\.[a-f0-9]{64}\.[a-f0-9]{32}\.tmp")


def store_snapshot(directory, raw):
    sha256 = hashlib.sha256(raw).hexdigest()
    folder = Path(directory)
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / (sha256 + ".bin")
    if target.is_symlink():
        raise ValueError("unexpected_snapshot_entry")
    if target.is_file() and target.stat().st_size == len(raw):
        with target.open("rb") as saved:
            if hashlib.file_digest(saved, "sha256").hexdigest() == sha256:
                return sha256
    temporary = folder / f".{sha256}.{uuid4().hex}.tmp"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        with temporary.open("rb") as saved:
            if hashlib.file_digest(saved, "sha256").hexdigest() != sha256:
                raise ValueError("snapshot_hash_mismatch")
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)
    return sha256
