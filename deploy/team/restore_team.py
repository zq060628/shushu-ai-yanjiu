"""Restore an authenticated team backup into a NEW database and runtime directory.

Runs offline under an operator-controlled maintenance identity; never starts services.
Admin recovery artifacts and runtime assets must use separate directory trees.
"""

import argparse
import json
import re
import shutil
from pathlib import Path

import psycopg
from psycopg import sql
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError

from research_ledger.backup import (
    BackupError,
    fingerprint,
    private_write,
    read_seal,
    restore_assets,
    validate_source,
)
from research_ledger.config import Settings
from research_ledger.db import make_engine

OWNER = "ledger_owner"
RUNTIME = "ledger_runtime"


def private_settings(path):
    path = Path(path)
    if path.is_symlink() or not path.is_file():
        raise BackupError("team_settings_requires_regular_private_file")
    return Settings(_env_file=None, **json.loads(path.read_text(encoding="utf-8")))


def pg_url(value):
    parsed = make_url(value)
    if (
        parsed.drivername != "postgresql+psycopg"
        or parsed.query
        or not parsed.host
        or not parsed.username
        or not parsed.password
    ):
        raise BackupError("team_restore_requires_explicit_psycopg_connection")
    return parsed


def connect(parsed):
    return psycopg.connect(parsed.set(drivername="postgresql").render_as_string(hide_password=False))


def role_policy(conn):
    rows = conn.execute(
        "SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, "
        "rolreplication, rolbypassrls FROM pg_roles WHERE rolname IN (%s, %s)",
        (OWNER, RUNTIME),
    ).fetchall()
    if len(rows) != 2 or any(not row[1] or any(row[2:]) for row in rows):
        raise BackupError("team_role_policy_not_satisfied")
    memberships = conn.execute(
        "SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname IN (%s,%s)",
        (OWNER, RUNTIME),
    ).fetchone()[0]
    if memberships:
        raise BackupError("team_roles_have_unexpected_memberships")


def runtime_grants(parsed, admin_user, expected_tables):
    if not re.fullmatch(r"ledger_restore_[0-9a-f]{32}", parsed.database or ""):
        raise BackupError("team_grants_requires_new_restore_database")
    with connect(parsed) as conn:
        conn.execute("SET LOCAL lock_timeout='5s'")
        role_policy(conn)
        relations = conn.execute(
            "SELECT c.relname,c.relkind,pg_get_userbyid(c.relowner) FROM pg_class c "
            "JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'"
        ).fetchall()
        if any(row[1] not in {"r", "p", "S", "i", "I"} for row in relations):
            raise BackupError("unsupported_team_schema_objects")
        tables = [r for r in relations if r[1] in {"r", "p"}]
        sequences = [r for r in relations if r[1] == "S"]
        if {r[0] for r in tables} != set(expected_tables) or any(
            r[2] not in {admin_user, OWNER} for r in tables + sequences
        ):
            raise BackupError("unexpected_team_restore_object_inventory")
        if conn.execute(
            "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace "
            "WHERE n.nspname='public'"
        ).fetchone()[0]:
            raise BackupError("unsupported_team_schema_functions")
        # Alter only this authenticated new database and its known public objects.
        # Never REASSIGN OWNED from an administrator across unrelated objects.
        conn.execute(
            sql.SQL("ALTER DATABASE {} OWNER TO {}").format(
                sql.Identifier(parsed.database), sql.Identifier(OWNER)
            )
        )
        for grantee in (sql.SQL("PUBLIC"), sql.Identifier(RUNTIME)):
            conn.execute(
                sql.SQL("REVOKE ALL ON DATABASE {} FROM {}").format(sql.Identifier(parsed.database), grantee)
            )
            conn.execute(sql.SQL("REVOKE ALL ON SCHEMA public FROM {}").format(grantee))
            conn.execute(sql.SQL("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM {}").format(grantee))
            conn.execute(sql.SQL("REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM {}").format(grantee))
        conn.execute(sql.SQL("ALTER SCHEMA public OWNER TO {}").format(sql.Identifier(OWNER)))
        for name, _, _ in tables:
            conn.execute(
                sql.SQL("ALTER TABLE {} OWNER TO {}").format(
                    sql.Identifier("public", name), sql.Identifier(OWNER)
                )
            )
        for name, _, _ in sequences:
            conn.execute(
                sql.SQL("ALTER SEQUENCE {} OWNER TO {}").format(
                    sql.Identifier("public", name), sql.Identifier(OWNER)
                )
            )
        conn.execute(
            "GRANT CONNECT ON DATABASE "
            + sql.Identifier(parsed.database).as_string(conn)
            + " TO ledger_runtime"
        )
        conn.execute("GRANT USAGE ON SCHEMA public TO ledger_runtime")
        conn.execute("GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ledger_runtime")
        conn.execute("GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ledger_runtime")
        conn.execute(
            "ALTER DEFAULT PRIVILEGES FOR ROLE ledger_owner IN SCHEMA public "
            "GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO ledger_runtime"
        )
        conn.execute(
            "ALTER DEFAULT PRIVILEGES FOR ROLE ledger_owner IN SCHEMA public "
            "GRANT USAGE,SELECT ON SEQUENCES TO ledger_runtime"
        )
        conn.execute("ALTER DEFAULT PRIVILEGES FOR ROLE ledger_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC")
    return len(tables), len(sequences)


def restore_team(
    *,
    backup,
    target,
    runtime_directory,
    key_file,
    admin_settings_file,
    runtime_settings_file,
    migration_settings_file,
    pg_bin,
):
    backup, target, runtime_directory = (Path(p).resolve() for p in (backup, target, runtime_directory))
    for a, b in ((backup, target), (backup, runtime_directory), (target, runtime_directory)):
        if a.is_relative_to(b) or b.is_relative_to(a):
            raise BackupError("team_recovery_and_runtime_trees_must_be_separate")
    if target.exists() or runtime_directory.exists():
        raise BackupError("team_restore_requires_new_directories")
    seal = read_seal(backup, key_file)
    if seal["database_kind"] != "postgresql":
        raise BackupError("team_restore_requires_postgres_backup")
    admin = pg_url(private_settings(admin_settings_file).database_url)
    runtime = pg_url(private_settings(runtime_settings_file).database_url)
    migration = pg_url(private_settings(migration_settings_file).database_url)
    if (
        runtime.username != RUNTIME
        or migration.username != OWNER
        or admin.username == RUNTIME
        or (admin.host, admin.port) != (runtime.host, runtime.port)
        or (admin.host, admin.port) != (migration.host, migration.port)
    ):
        raise BackupError("team_restore_connection_roles_or_cluster_mismatch")
    with connect(admin.set(database="postgres")) as conn:
        role_policy(conn)
    # Authenticate both new role credentials before creating any recovery target.
    for parsed in (runtime, migration):
        with connect(parsed) as conn:
            if conn.execute("SELECT current_user").fetchone()[0] != parsed.username:
                raise BackupError("team_role_login_mismatch")
    restored = restore_assets(
        backup, target, key_file, pg_admin_url=admin.render_as_string(hide_password=False), pg_bin=pg_bin
    )
    destination = pg_url(restored.database_url)
    count, sequences = runtime_grants(destination, admin.username, seal["tables"])
    # Only runtime credentials and app data go in the directory mounted by API/worker.
    # Admin restore-settings/restore-target and database.dump stay in target.
    runtime_directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    for name in ("source-snapshots", "model-config", "source-config"):
        shutil.copytree(target / name, runtime_directory / name)
    values = restored.model_dump()
    values.update(
        database_url=runtime.set(database=destination.database).render_as_string(hide_password=False),
        snapshot_dir=str(runtime_directory / "source-snapshots"),
        model_config_dir=str(runtime_directory / "model-config"),
        source_config_dir=str(runtime_directory / "source-config"),
        host="0.0.0.0",
        port=8765,
        require_expiring_credentials=True,
    )
    settings = Settings(_env_file=None, **values)
    engine = make_engine(settings.database_url)
    try:
        actual = fingerprint(engine)
        if {k: v for k, v in actual.items() if k != "worker_heartbeats"} != {
            k: v for k, v in seal["tables"].items() if k != "worker_heartbeats"
        }:
            raise BackupError("team_runtime_restore_fingerprint_mismatch")
        validate_source(engine, settings)
    finally:
        engine.dispose()
    private_write(
        runtime_directory / "runtime-settings.json", json.dumps(values, ensure_ascii=False).encode()
    )
    migration_values = dict(values)
    migration_values["database_url"] = migration.set(database=destination.database).render_as_string(
        hide_password=False
    )
    private_write(
        target / "migration-settings.json", json.dumps(migration_values, ensure_ascii=False).encode()
    )
    receipt = dict(
        format="shushu-team-runtime-handoff-v1",
        verified=True,
        tables=count,
        sequences=sequences,
        runtime_role=RUNTIME,
        object_owner=OWNER,
        admin_artifacts_separate=True,
        migration_configuration_targets_restored_database=True,
        services_started=False,
        runtime_observations_reset=["worker_heartbeats"],
        source_backup_modified=False,
    )
    private_write(target / "team-runtime-complete.json", json.dumps(receipt).encode())
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in (
        "backup",
        "target",
        "runtime-directory",
        "key-file",
        "admin-settings-file",
        "runtime-settings-file",
        "migration-settings-file",
        "pg-bin",
    ):
        parser.add_argument("--" + name, required=True, type=Path)
    args = parser.parse_args()
    try:
        result = restore_team(**vars(args))
    except (BackupError, OSError, ValueError, SQLAlchemyError, psycopg.Error):
        parser.exit(
            1,
            "Team restore failed. Preserve partial database/directories; do not start services or print private settings.\n",
        )
    print(json.dumps(result))


if __name__ == "__main__":
    main()
