"""Offline backup/restore CLI. Stop API and worker before backup; never auto-start after restore."""

import argparse
import json
import os

from sqlalchemy.exc import SQLAlchemyError

from research_ledger.backup import BackupError, backup_assets, create_key, restore_assets
from research_ledger.config import Settings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    key = sub.add_parser("keygen")
    key.add_argument("--key-file", required=True)
    for name in ("backup", "restore"):
        command = sub.add_parser(name)
        command.add_argument("--key-file", required=True)
        command.add_argument("--pg-bin")
        if name == "backup":
            command.add_argument("--output", required=True)
            command.add_argument("--settings-file")
            command.add_argument("--services-stopped", action="store_true", required=True)
        else:
            command.add_argument("--backup", required=True)
            command.add_argument("--target", required=True)
    args = parser.parse_args()
    try:
        if args.command == "keygen":
            create_key(args.key_file)
            print("Key created. Keep it separate from the backup and restrict file access.")
        elif args.command == "backup":
            if args.settings_file:
                with open(args.settings_file, encoding="utf-8") as stream:
                    settings = Settings(_env_file=None, **json.load(stream))
            else:
                settings = Settings()
            print(
                json.dumps(
                    backup_assets(
                        settings,
                        args.output,
                        args.key_file,
                        services_stopped=args.services_stopped,
                        pg_bin=args.pg_bin,
                    )
                )
            )
        else:
            restore_assets(
                args.backup,
                args.target,
                args.key_file,
                pg_admin_url=os.environ.get("LEDGER_RESTORE_DATABASE_URL"),
                pg_bin=args.pg_bin,
            )
            print("Restore verified. Private settings saved in restore-settings.json. No services started.")
    except BackupError as error:
        parser.exit(1, str(error) + "\n")
    except (OSError, ValueError, KeyError, SQLAlchemyError):
        parser.exit(1, "Backup/restore failed; check private paths, configuration and service state.\n")


if __name__ == "__main__":
    main()
