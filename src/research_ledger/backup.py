"""Offline asset backups. Stop ALL API/worker writers before using this module.

The worker lock is enforced; stopping API writers is an operator precondition.
A signed/encrypted seal binds database/file hashes to private configuration.
Restore never overwrites a directory or an existing PostgreSQL database.
"""

import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
from pathlib import Path
from urllib.parse import quote
from uuid import UUID, uuid4

from cryptography.fernet import Fernet, InvalidToken
from sqlalchemy import MetaData, Table, delete, inspect, select, text, update
from sqlalchemy.engine import make_url

from .catalog_projection_v1 import ROW_FIELDS, index_values
from .config import Settings
from .db import (
    AssistantTurn,
    DiscoveryJob,
    Document,
    DocumentCatalog,
    MemberSession,
    Run,
    WorkerHeartbeat,
    make_engine,
    now,
    sessions,
)
from .snapshot_store import PENDING_SNAPSHOT
from .worker_runtime import worker_runtime

FORMAT = "shushu-offline-assets-v1"
MAX_SEAL = 16 * 1024 * 1024


class BackupError(ValueError):
    pass


def private_write(path, value):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(value)


def create_key(path):
    private_write(Path(path), Fernet.generate_key())


def file_hash(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fingerprint(engine):
    """Stream ordered, typed rows; no full texts or credentials in the result."""
    result = {}
    with engine.connect() as connection:
        for name in sorted(inspect(connection).get_table_names()):
            table = Table(name, MetaData(), autoload_with=connection)
            if not list(table.primary_key):
                raise BackupError("table_without_primary_key")
            digest, count = hashlib.sha256(), 0
            rows = (
                connection.execution_options(stream_results=True)
                .execute(select(table).order_by(*table.primary_key.columns))
                .mappings()
            )
            for row in rows:
                digest.update(json.dumps(dict(row), sort_keys=True, ensure_ascii=False, default=str).encode())
                digest.update(b"\n")
                count += 1
            result[name] = {"rows": count, "sha256": digest.hexdigest()}
    return result


def snapshot_files(settings):
    root = Path(settings.snapshot_dir)
    found = {}
    if root.exists():
        for path in root.iterdir():
            if not path.is_symlink() and path.is_file() and PENDING_SNAPSHOT.fullmatch(path.name):
                continue
            if path.is_symlink() or not path.is_file() or not re.fullmatch(r"[a-f0-9]{64}\.bin", path.name):
                raise BackupError("unexpected_snapshot_entry")
            if file_hash(path) != path.stem:
                raise BackupError("snapshot_hash_mismatch")
            found[path.name] = path
    return found


def private_configuration(settings):
    value = {"settings": settings.model_dump(), "models": {}, "sources": {}}
    total_size = 0
    for kind, folder in (("models", settings.model_config_dir), ("sources", settings.source_config_dir)):
        root = Path(folder)
        if not root.exists():
            continue
        for path in root.iterdir():
            if path.is_symlink() or not path.is_file() or path.suffix != ".json":
                raise BackupError("unexpected_configuration_entry")
            if str(UUID(path.stem)) != path.stem:
                raise BackupError("unexpected_configuration_entry")
            total_size += path.stat().st_size
            if total_size > MAX_SEAL // 4:
                raise BackupError("configuration_too_large")
            value[kind][path.name] = json.loads(path.read_text(encoding="utf-8"))
    return value


def validate_source(engine, settings):
    if engine.dialect.name == "postgresql":
        with engine.connect() as connection:
            inspector = inspect(connection)
            if connection.scalar(text("SELECT current_schema()")) != "public" or any(
                schema not in {"public", "information_schema"} and not schema.startswith("pg_")
                for schema in inspector.get_schema_names()
            ):
                raise BackupError("backup_requires_dedicated_public_schema")
    files = snapshot_files(settings)
    with sessions(engine)() as session:
        indexed = {
            row["id"]: dict(row) for row in session.execute(select(DocumentCatalog.__table__)).mappings()
        }
        for model in (DiscoveryJob, Run, AssistantTurn):
            if session.scalar(select(model.id).where(model.status == "running").limit(1)):
                raise BackupError("running_work_requires_reconciliation")
        for row in session.scalars(select(Document)):
            expected = index_values(
                {key: getattr(row, key) for key in (*ROW_FIELDS, "content")}, engine.dialect.name
            )
            if indexed.pop(row.id, None) != expected:
                raise BackupError("catalog_index_incomplete")
            sha = row.content.get("provenance", {}).get("raw_sha256")
            if sha and (not re.fullmatch(r"[a-f0-9]{64}", sha) or sha + ".bin" not in files):
                raise BackupError("referenced_snapshot_missing")
            if hashlib.sha256(row.text.encode()).hexdigest() != row.text_hash:
                raise BackupError("document_text_hash_mismatch")
        if indexed:
            raise BackupError("catalog_index_orphaned")
    return files


def pg_command(binary_dir, program, url, args):
    if binary_dir is None:
        raise BackupError("pg_binary_directory_required")
    parsed = make_url(url) if isinstance(url, str) else url
    if parsed.query:
        raise BackupError("pg_backup_requires_default_schema_connection")
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PG")}
    env["PGPASSWORD"] = parsed.password or ""
    executable = Path(binary_dir) / (program + (".exe" if os.name == "nt" else ""))
    result = subprocess.run(
        [
            str(executable),
            "-h",
            parsed.host or "127.0.0.1",
            "-p",
            str(parsed.port or 5432),
            "-U",
            parsed.username,
            "--dbname",
            parsed.database,
            *args,
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    if result.returncode:
        raise BackupError(program + "_failed")


def backup_assets(settings, output, key_file, *, services_stopped=False, pg_bin=None):
    if not services_stopped:
        raise BackupError("stop_all_api_and_worker_writers_first")
    output, key_file = Path(output).resolve(), Path(key_file).resolve()
    if key_file.is_relative_to(output):
        raise BackupError("key_must_be_outside_backup")
    cipher = Fernet(key_file.read_bytes())
    output.mkdir(parents=True, exist_ok=False, mode=0o700)
    engine = make_engine(settings.database_url)
    try:
        with worker_runtime(engine) as owner:
            owner.assert_owned()
            files = validate_source(engine, settings)
            configs = private_configuration(settings)
            before = fingerprint(engine)
            kind = engine.dialect.name
            database_name = "database.sqlite" if kind == "sqlite" else "database.dump"
            database = output / database_name
            if kind == "sqlite":
                source = Path(engine.url.database).resolve()
                uri = "file:" + quote(source.as_posix(), safe="/:") + "?mode=ro"
                with sqlite3.connect(uri, uri=True) as src, sqlite3.connect(database) as dst:
                    src.backup(dst)
            else:
                pg_command(pg_bin, "pg_dump", engine.url, ["-Fc", "--file", str(database)])
            snapshots = output / "snapshots"
            snapshots.mkdir()
            for name, path in files.items():
                shutil.copyfile(path, snapshots / name)
            inventory = {database_name: file_hash(database)}
            inventory.update({"snapshots/" + name: file_hash(snapshots / name) for name in files})
            owner.assert_owned()
            if (
                fingerprint(engine) != before
                or private_configuration(settings) != configs
                or {n: file_hash(p) for n, p in snapshot_files(settings).items()}
                != {n: inventory["snapshots/" + n] for n in files}
            ):
                raise BackupError("source_changed_during_backup")
            seal = {
                "format": FORMAT,
                "created_at": now(),
                "database_kind": kind,
                "files": inventory,
                "tables": before,
                "private": configs,
            }
            raw = json.dumps(seal, ensure_ascii=False, sort_keys=True).encode()
            if len(raw) > MAX_SEAL // 2:
                raise BackupError("configuration_too_large")
            # Written last: an interrupted directory has no valid completion seal.
            private_write(output / "seal.fernet", cipher.encrypt(raw))
            return {
                "database_kind": kind,
                "tables": len(before),
                "snapshots": len(files),
                "sealed": True,
                "format": FORMAT,
            }
    finally:
        engine.dispose()


def read_seal(folder, key_file):
    folder = Path(folder).resolve()
    seal_path = folder / "seal.fernet"
    if seal_path.is_symlink() or seal_path.stat().st_size > MAX_SEAL:
        raise BackupError("invalid_backup_seal")
    try:
        seal = json.loads(Fernet(Path(key_file).read_bytes()).decrypt(seal_path.read_bytes()))
    except (InvalidToken, ValueError, TypeError):
        raise BackupError("backup_authentication_failed") from None
    if seal.get("format") != FORMAT or seal.get("database_kind") not in {"sqlite", "postgresql"}:
        raise BackupError("unsupported_backup_format")
    names = set(seal["files"])
    database = "database.sqlite" if seal["database_kind"] == "sqlite" else "database.dump"
    if database not in names or any(
        n != database and not re.fullmatch(r"snapshots/[a-f0-9]{64}\.bin", n) for n in names
    ):
        raise BackupError("invalid_backup_inventory")
    snapshot_root = folder / "snapshots"
    if (
        snapshot_root.is_symlink()
        or not snapshot_root.is_dir()
        or {p.name for p in folder.iterdir()} != {database, "snapshots", "seal.fernet"}
        or {p.name for p in snapshot_root.iterdir()}
        != {n.split("/")[1] for n in names if n.startswith("snapshots/")}
    ):
        raise BackupError("unexpected_backup_entry")
    for name, expected in seal["files"].items():
        path = folder / name
        if path.is_symlink() or path.parent.is_symlink() or not path.is_file() or file_hash(path) != expected:
            raise BackupError("backup_file_integrity_failed")
    return seal


def restore_assets(folder, target, key_file, *, pg_admin_url=None, pg_bin=None):
    folder, target = Path(folder).resolve(), Path(target).resolve()
    seal = read_seal(folder, key_file)  # Authenticate before any database creation.
    if target.exists() or target.is_relative_to(folder) or folder.is_relative_to(target):
        raise BackupError("restore_requires_new_separate_directory")
    target.mkdir(parents=True, mode=0o700)
    values = seal["private"]["settings"]
    if seal["database_kind"] == "sqlite":
        shutil.copyfile(folder / "database.sqlite", target / "ledger.db")
        if file_hash(target / "ledger.db") != seal["files"]["database.sqlite"]:
            raise BackupError("backup_changed_during_restore")
        database_url = "sqlite:///" + (target / "ledger.db").as_posix()
        with sqlite3.connect(target / "ledger.db") as conn:
            if conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise BackupError("restored_database_integrity_failed")
    else:
        if not pg_admin_url:
            raise BackupError("pg_admin_connection_required")
        parsed = make_url(pg_admin_url)
        if parsed.get_backend_name() != "postgresql" or parsed.query:
            raise BackupError("pg_backup_requires_default_schema_connection")
        staged_dump = target / "database.dump"
        shutil.copyfile(folder / "database.dump", staged_dump)
        if file_hash(staged_dump) != seal["files"]["database.dump"]:
            raise BackupError("backup_changed_during_restore")
        database_name = "ledger_restore_" + uuid4().hex
        admin = make_engine(parsed.set(database="postgres").render_as_string(hide_password=False))
        try:
            with admin.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:
                connection.execute(text(f'CREATE DATABASE "{database_name}"'))
        finally:
            admin.dispose()
        database_url = parsed.set(database=database_name).render_as_string(hide_password=False)
        # Save private destination information even if pg_restore fails, so an
        # operator can inspect the new partial database without touching the source.
        private_write(target / "restore-target.json", json.dumps({"database_url": database_url}).encode())
        pg_command(
            pg_bin,
            "pg_restore",
            database_url,
            ["--exit-on-error", "--no-owner", str(staged_dump)],
        )
    for kind, name in (("models", "model-config"), ("sources", "source-config")):
        (target / name).mkdir()
        for filename, config in seal["private"][kind].items():
            if (
                not re.fullmatch(r"[a-f0-9-]{36}\.json", filename)
                or str(UUID(filename[:-5])) != filename[:-5]
            ):
                raise BackupError("invalid_private_configuration_name")
            private_write(target / name / filename, json.dumps(config, ensure_ascii=False).encode())
    (target / "source-snapshots").mkdir()
    for name, expected in seal["files"].items():
        if name.startswith("snapshots/"):
            destination = target / "source-snapshots" / name.split("/")[1]
            shutil.copyfile(folder / name, destination)
            if file_hash(destination) != expected:
                raise BackupError("backup_changed_during_restore")
    values.update(
        database_url=database_url,
        snapshot_dir=str(target / "source-snapshots"),
        model_config_dir=str(target / "model-config"),
        source_config_dir=str(target / "source-config"),
        host="127.0.0.1",
        port=8767,
    )
    restored = Settings(_env_file=None, **values)
    engine = make_engine(database_url)
    try:
        if fingerprint(engine) != seal["tables"]:
            raise BackupError("restored_database_fingerprint_mismatch")
        validate_source(engine, restored)
        reset_observations = []
        tables = inspect(engine).get_table_names()
        # Verify the complete saved database before discarding instance-local access state.
        with engine.begin() as connection:
            if "worker_heartbeats" in tables:
                connection.execute(update(WorkerHeartbeat).values(phase="stopped"))
                reset_observations.append("worker_heartbeats")
            if "member_sessions" in tables and connection.execute(delete(MemberSession)).rowcount:
                reset_observations.append("member_sessions")
        private_write(
            target / "restore-settings.json", json.dumps(restored.model_dump(), ensure_ascii=False).encode()
        )
        private_write(
            target / "restore-complete.json",
            json.dumps(
                {
                    "format": FORMAT,
                    "verified": True,
                    "tables": len(seal["tables"]),
                    "services_started": False,
                    "runtime_observations_reset": reset_observations,
                }
            ).encode(),
        )
        return restored
    finally:
        engine.dispose()
