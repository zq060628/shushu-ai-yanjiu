"""Audit/rebuild derived directory rows in a stopped instance, never run research tasks."""

import argparse
import json
from pathlib import Path

from research_ledger.catalog_maintenance import maintain_catalog
from research_ledger.config import Settings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["check", "rebuild"])
    parser.add_argument("--settings-file")
    parser.add_argument("--services-stopped", action="store_true")
    args = parser.parse_args()
    try:
        settings = (
            Settings(_env_file=None, **json.loads(Path(args.settings_file).read_text("utf-8")))
            if args.settings_file
            else Settings()
        )
        result = maintain_catalog(
            settings, repair=args.command == "rebuild", services_stopped=args.services_stopped
        )
        print(json.dumps(result))
        return 0 if result["index_consistent"] else 2
    except Exception:
        print("Catalogue operation failed; verify schema, stopped services, configuration and task state.")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
