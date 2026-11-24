"""Stable command-line identity for Windows-managed API/worker instances."""

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path
from uuid import uuid4


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--instance", required=True)
    parser.add_argument("--settings-file")
    parser.add_argument("--launch", action="store_true")
    parser.add_argument(
        "--role",
        choices=[
            "api",
            "worker",
            "describe",
            "init",
            "demo",
            "supervisor",
            "observer",
            "supervision-enable",
            "supervision-signature",
            "check-schema",
        ],
        required=True,
    )
    args = parser.parse_args()
    os.chdir(Path(__file__).resolve().parent.parent)
    if args.launch:
        if args.role not in {"api", "worker", "supervisor", "observer"} or sys.platform != "win32":
            parser.error("Only managed Windows service roles can be launched")
        stamp = uuid4().hex
        folder = Path(args.instance)
        with (
            (folder / f"{args.role}-{stamp}.log").open("wb") as out,
            (folder / f"{args.role}-{stamp}.err.log").open("wb") as err,
        ):
            process = subprocess.Popen(
                [sys.executable, "-X", "utf8", str(Path(__file__).resolve())]
                + [a for a in sys.argv[1:] if a != "--launch"],
                stdin=subprocess.DEVNULL,
                stdout=out,
                stderr=err,
                close_fds=True,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        print(process.pid)
        return
    if args.role == "observer":
        from service_observation import run
        from supervision import signature

        from research_ledger.config import Settings

        settings = (
            Settings(_env_file=None, **json.loads(Path(args.settings_file).read_text(encoding="utf-8")))
            if args.settings_file
            else Settings()
        )
        root = Path(__file__).resolve().parent.parent
        run(
            settings,
            args.instance,
            signature(root, args.settings_file),
            signature_reader=lambda: signature(root, args.settings_file),
        )
        return
    if args.role.startswith("supervision-") or args.role == "supervisor":
        from supervision import enable, run, signature

        root = Path(__file__).resolve().parent.parent
        if args.role == "supervision-enable":
            enable(root, args.instance, args.settings_file)
        elif args.role == "supervision-signature":
            print(signature(root, args.settings_file))
        else:
            run(root, args.instance, args.settings_file)
        return
    from research_ledger.config import Settings

    if args.role in {"describe", "init", "demo", "check-schema"}:
        settings = (
            Settings(_env_file=None, **json.loads(Path(args.settings_file).read_text(encoding="utf-8")))
            if args.settings_file
            else Settings()
        )
        if args.role == "describe":
            print(json.dumps({"host": settings.host, "port": settings.port}))
            return
        if args.role == "check-schema":
            from sqlalchemy import inspect, text
            from sqlalchemy.engine import make_url

            from research_ledger.db import make_engine
            from research_ledger.operations import SCHEMA_REVISION

            database = make_url(settings.database_url)
            if database.get_backend_name() == "sqlite" and (
                not database.database or not Path(database.database).is_file()
            ):
                raise ValueError("existing_sqlite_database_required")
            engine = make_engine(settings.database_url)
            try:
                with engine.connect() as connection:
                    if set(connection.execute(text("SELECT version_num FROM alembic_version")).scalars()) != {
                        SCHEMA_REVISION
                    }:
                        raise ValueError("schema_mismatch")
            finally:
                engine.dispose()
            return
    from research_ledger.cli import main as cli

    sys.argv = ["ledger"]
    if args.settings_file:
        sys.argv.extend(["--settings-file", args.settings_file])
    sys.argv.append("serve" if args.role == "api" else args.role)
    if args.role in {"init", "demo"}:
        from sqlalchemy import inspect, text

        from research_ledger.db import make_engine
        from research_ledger.worker_runtime import worker_runtime

        engine = make_engine(settings.database_url)
        try:
            with worker_runtime(engine):
                if args.role == "init":
                    tables = set(inspect(engine).get_table_names())
                    if tables - {"alembic_version"}:
                        if "alembic_version" not in tables:
                            raise ValueError("existing_database_has_no_migration_history")
                        with engine.connect() as connection:
                            if not connection.scalar(text("SELECT version_num FROM alembic_version")):
                                raise ValueError("existing_database_has_empty_migration_history")
                cli()
        finally:
            engine.dispose()
    else:
        cli()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(
            f"Managed service failed ({type(error).__name__}); inspect configuration and service state.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
