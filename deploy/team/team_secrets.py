"""Create a fresh private configuration directory for compose.team.yaml."""

import argparse
import csv
import io
import json
import os
import re
import secrets
import subprocess
from pathlib import Path
from urllib.parse import quote


def restrict_directory(path):
    if os.name != "nt":
        path.chmod(0o700)
        return
    result = subprocess.run(["whoami", "/user", "/fo", "csv", "/nh"], capture_output=True, check=True)
    entries = list(csv.reader(io.StringIO(result.stdout.decode(errors="replace"))))
    sid = entries[0][-1].strip()
    if not re.fullmatch(r"S-1-\d+(?:-\d+)+", sid):
        raise RuntimeError("cannot_resolve_current_user_sid")
    subprocess.run(
        ["icacls", str(path), "/inheritance:r", "/grant:r", f"*{sid}:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"],
        capture_output=True,
        check=True,
    )


def create(directory, *, container_file_owners=False, api_uid=1000, postgres_uid=999):
    if container_file_owners and (os.name == "nt" or os.geteuid() != 0):
        raise RuntimeError("container_file_owners_requires_linux_root_operator")
    if api_uid <= 0 or postgres_uid <= 0:
        raise RuntimeError("container_ids_must_be_nonroot")
    path = Path(directory).absolute()
    # Never reuse a directory or overwrite/rotate live credentials on rerun.
    path.mkdir(mode=0o700, exist_ok=False)
    restrict_directory(path)
    passwords = {role: secrets.token_urlsafe(36) for role in ("postgres", "owner", "runtime")}
    settings = {}
    for role, user in (("owner", "ledger_owner"), ("runtime", "ledger_runtime")):
        settings[role] = dict(
            database_url=f"postgresql+psycopg://{user}:{quote(passwords[role], safe='')}@postgres:5432/ledger",
            host="0.0.0.0",
            port=8765,
            require_expiring_credentials=True,
            snapshot_dir="/app/data/source-snapshots",
            model_config_dir="/app/data/model-config",
            source_config_dir="/app/data/source-config",
            llm_api_key="",
            llm_base_url="",
        )
    files = {role + "-password": value + "\n" for role, value in passwords.items()}
    files["migration-settings.json"] = json.dumps(settings["owner"], indent=2) + "\n"
    files["runtime-settings.json"] = json.dumps(settings["runtime"], indent=2) + "\n"
    for name, content in files.items():
        fd = os.open(path / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        if container_file_owners:
            uid = api_uid if name.endswith(".json") else postgres_uid
            os.chown(path / name, uid, uid)
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", required=True, type=Path)
    parser.add_argument(
        "--container-file-owners",
        action="store_true",
        help="Linux root operator only: assign new secret files to container UIDs",
    )
    parser.add_argument("--api-uid", type=int, default=1000)
    parser.add_argument("--postgres-uid", type=int, default=999)
    args = parser.parse_args()
    try:
        path = create(
            args.directory,
            container_file_owners=args.container_file_owners,
            api_uid=args.api_uid,
            postgres_uid=args.postgres_uid,
        )
    except (OSError, RuntimeError, subprocess.SubprocessError):
        parser.exit(
            1,
            "Private setup failed. Preserve partial directory; do not overwrite it or print its contents.\n",
        )
    print(f"Created private team configuration: {path}")
    print("Passwords were not printed. Use this directory only for a new empty team database.")


if __name__ == "__main__":
    main()
