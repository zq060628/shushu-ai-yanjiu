"""Archive application code only. Never migrate, start services, or restore user data."""

import argparse
import ast
import hashlib
import io
import json
import os
import re
import stat
import sys
import tomllib
import zipfile
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath

FORMAT = "shushu-source-v1"
MAX_FILE = 64 * 1024 * 1024
MAX_TOTAL = 256 * 1024 * 1024
MAX_FILES = 2000
MANIFEST = "release-manifest.json"
ROOT_FILES = {"pyproject.toml", "uv.lock", "alembic.ini"}
WORKSPACE_FILES = {"README.md", "多智能体科研空白发现方案.md", "打开工作台.cmd"}
VENDOR_WHEELS = {
    "vendor/pypdf-6.1.3-py3-none-any.whl",
    "vendor/pypdf-7.1.1-py3-none-any.whl",
}
SCRIPT_FILES = {
    "start.ps1",
    "stop.ps1",
    "service-control.ps1",
    "managed_service.py",
    "supervision.py",
    "supervision-tick.ps1",
    "service_observation.py",
    "backup_assets.py",
    "release_bundle.py",
    "catalog_index.py",
    "task-control.ps1",
    "service-host.ps1",
    "service-task.ps1",
}
# Accept archived V1 manuals on restore. New packages ship the current root guides.
DOC_FOLDERS = ("docs", "design")
DOC_FILES = {
    "release_bundle.md",
    "backup_restore.md",
    "member_accounts.md",
    "readiness_operations.md",
    "windows_service_operations.md",
    "service_observation.md",
    "windows_service_task.md",
}
REQUIRED = ROOT_FILES | {
    "src/research_ledger/__init__.py",
    "src/research_ledger/cli.py",
    "src/research_ledger/operations.py",
    "src/research_ledger/static/index.html",
    "migrations/env.py",
    "migrations/script.py.mako",
}
# V1 archives before optional supervision/observation remain verifiable/restorable.
REQUIRED |= {
    "scripts/" + name
    for name in SCRIPT_FILES
    if not name.startswith("supervision") and name not in {
        "service_observation.py", "catalog_index.py", "task-control.ps1", "service-host.ps1", "service-task.ps1"
    }
}


class ReleaseError(ValueError):
    pass


def sha(data):
    return hashlib.sha256(data).hexdigest()


def safe_name(name):
    if not isinstance(name, str) or not name or "\\" in name or name.startswith("/"):
        return False
    parts = name.split("/")
    reserved = {"CON", "PRN", "AUX", "NUL", *[f"{p}{n}" for p in ("COM", "LPT") for n in range(1, 10)]}
    return all(
        p not in {"", ".", ".."}
        and not p.startswith(".")
        and not p.endswith((".", " "))
        and not any(ord(c) < 32 or c in '<>:"|?*' for c in p)
        and p.split(".")[0].upper() not in reserved
        for p in parts
    )


def included(name):
    if not safe_name(name):
        return False
    p = PurePosixPath(name)
    if name in ROOT_FILES or name in WORKSPACE_FILES or name == "src/research_ledger/RESEARCH_PLANNING_LICENSES.txt":
        return True
    if len(p.parts) == 2:
        if p.parts[0] == "scripts":
            return p.name in SCRIPT_FILES
        if p.parts[0] in DOC_FOLDERS:
            return p.name in DOC_FILES
        if p.parts[0] == "vendor":
            return name in VENDOR_WHEELS or p.name == "README.md"
    if "__pycache__" in p.parts:
        return False
    if p.parent.as_posix() == "src/research_ledger/static/vendor/pdfjs":
        return p.suffix in {".mjs", ".pfb"} or p.name in {"LICENSE", "LICENSE_FOXIT"}
    if p.parent.as_posix() == "src/research_ledger/static/vendor/tesseract":
        return p.name in {"eng.traineddata.gz", "tesseract-core.asm.js", "LICENSE", "NOTICE"}
    if p.parts[:2] == ("src", "research_ledger"):
        return (len(p.parts) == 3 and p.suffix == ".py") or (
            len(p.parts) >= 4 and p.parts[2] == "static" and p.suffix in {".js", ".css", ".html", ".svg", ".png", ".mp4"}
        )
    return p.parts[0] == "migrations" and (p.suffix == ".py" or name == "migrations/script.py.mako")


def plain_path(path):
    """Reject symlinks and Windows junction/reparse paths before reading/writing."""
    path = Path(os.path.abspath(path))
    for parent in [*reversed(path.parents), path]:
        try:
            info = parent.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ReleaseError("linked_path_not_allowed")
    return path


def pdf_wheel(project_config):
    try:
        wheel = project_config["tool"]["uv"]["sources"]["pypdf"]["path"]
    except (KeyError, TypeError) as error:
        raise ReleaseError("vendored_pdf_dependency_missing") from error
    if not isinstance(wheel, str) or wheel not in VENDOR_WHEELS:
        raise ReleaseError("vendored_pdf_dependency_invalid")
    return wheel


def source_files(root):
    root = plain_path(root)
    wheel = pdf_wheel(tomllib.loads(plain_path(root / "pyproject.toml").read_text(encoding="utf-8")))
    names = ROOT_FILES | WORKSPACE_FILES | {wheel}
    names |= {"scripts/" + name for name in SCRIPT_FILES}
    for folder in ("src/research_ledger", "migrations", "vendor"):
        start = plain_path(root / folder)
        for parent, directories, files in os.walk(start, followlinks=False):
            directories[:] = [d for d in directories if not d.startswith(".") and d != "__pycache__"]
            for directory in directories:
                plain_path(Path(parent) / directory)
            for name in files:
                relative = (Path(parent) / name).relative_to(root).as_posix()
                if included(relative) and (relative not in VENDOR_WHEELS or relative == wheel):
                    names.add(relative)
    if not REQUIRED <= names or len(names) > MAX_FILES:
        raise ReleaseError("source_inventory_incomplete")
    payload = {}
    total = 0
    for name in sorted(names):
        path = plain_path(root / name)
        if not path.is_file() or path.stat().st_size > MAX_FILE:
            raise ReleaseError("source_file_missing_or_oversized")
        data = path.read_bytes()
        total += len(data)
        if len(data) > MAX_FILE or total > MAX_TOTAL:
            raise ReleaseError("source_size_limit")
        payload[name] = data
    return payload


def metadata(payload):
    config = tomllib.loads(payload["pyproject.toml"].decode("utf-8"))
    if payload.keys() & VENDOR_WHEELS != {pdf_wheel(config)}:
        raise ReleaseError("vendored_pdf_dependency_inventory_mismatch")
    project = config["project"]
    tree = ast.parse(payload["src/research_ledger/operations.py"].decode("utf-8"))
    revision = next(
        ast.literal_eval(n.value)
        for n in tree.body
        if isinstance(n, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "SCHEMA_REVISION" for t in n.targets)
    )
    return {
        "application_version": project["version"],
        "python_requirement": project["requires-python"],
        "schema_revision": revision,
        "lock_sha256": sha(payload["uv.lock"]),
    }


def pack(root, output):
    root = plain_path(root)
    output = plain_path(output)
    if output.exists() or not output.parent.is_dir():
        raise ReleaseError("output_must_be_new_in_existing_directory")
    payload = source_files(root)
    manifest = {
        "format": FORMAT,
        "created_at": datetime.now(UTC).isoformat(),
        **metadata(payload),
        "files": {name: {"sha256": sha(data), "size": len(data)} for name, data in payload.items()},
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(MANIFEST, json.dumps(manifest, ensure_ascii=False, sort_keys=True).encode())
        for name, data in payload.items():
            archive.writestr(name, data)
    # Freeze source inventory as well as bytes; concurrent edits cannot silently yield a mixed build.
    if source_files(root) != payload:
        raise ReleaseError("source_changed_during_archive")
    data = buffer.getvalue()
    with output.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    return {"sha256": sha(data), "files": len(payload), **metadata(payload)}


def unique_json(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ReleaseError("duplicate_manifest_key")
        result[key] = value
    return result


def verified_payload(bundle, expected_sha256):
    bundle = plain_path(bundle)
    if not re.fullmatch(r"[0-9a-f]{64}", expected_sha256) or bundle.stat().st_size > MAX_TOTAL:
        raise ReleaseError("invalid_digest_or_archive_size")
    data = bundle.read_bytes()
    if sha(data) != expected_sha256:
        raise ReleaseError("archive_digest_mismatch")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        infos = archive.infolist()
        names = [item.filename for item in infos]
        if len(names) > MAX_FILES + 1 or len({n.casefold() for n in names}) != len(names):
            raise ReleaseError("duplicate_or_excessive_entries")
        if MANIFEST not in names or not REQUIRED <= set(names):
            raise ReleaseError("archive_inventory_incomplete")
        if sum(i.file_size for i in infos) > MAX_TOTAL:
            raise ReleaseError("archive_expansion_limit")
        for item in infos:
            mode = (item.external_attr >> 16) & 0xFFFF
            if (item.filename != MANIFEST and not included(item.filename)) or item.is_dir():
                raise ReleaseError("unexpected_archive_path")
            if stat.S_IFMT(mode) not in {0, stat.S_IFREG} or item.file_size > MAX_FILE:
                raise ReleaseError("invalid_archive_entry")
            if item.flag_bits & 1:
                raise ReleaseError("encrypted_archive_not_supported")
        manifest = json.loads(archive.read(MANIFEST), object_pairs_hook=unique_json)
        if manifest.get("format") != FORMAT or set(manifest.get("files", {})) != set(names) - {MANIFEST}:
            raise ReleaseError("manifest_inventory_mismatch")
        payload = {}
        for name, entry in manifest["files"].items():
            content = archive.read(name)
            if entry != {"size": len(content), "sha256": sha(content)}:
                raise ReleaseError("file_digest_mismatch")
            payload[name] = content
        if any(manifest.get(k) != v for k, v in metadata(payload).items()):
            raise ReleaseError("manifest_metadata_mismatch")
    return manifest, payload


def restore(bundle, expected_sha256, target):
    # Validate everything before creating the target; never extractall or overwrite an existing checkout.
    manifest, payload = verified_payload(bundle, expected_sha256)
    target = plain_path(target)
    if target.exists() or not target.parent.is_dir():
        raise ReleaseError("target_must_be_new_in_existing_directory")
    target.mkdir()
    for name, data in payload.items():
        path = plain_path(target / name)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as stream:
            stream.write(data)
    if any(sha((target / name).read_bytes()) != sha(data) for name, data in payload.items()):
        raise ReleaseError("restored_file_mismatch")
    with (target / MANIFEST).open("x", encoding="utf-8") as stream:
        json.dump({**manifest, "archive_sha256": expected_sha256}, stream, ensure_ascii=False, indent=2)
    return {"files": len(payload), "archive_sha256": expected_sha256, **metadata(payload)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    build = sub.add_parser("pack")
    build.add_argument("--root", default=str(Path(__file__).resolve().parents[1]))
    build.add_argument("--output", required=True)
    for name in ("verify", "restore"):
        p = sub.add_parser(name)
        p.add_argument("--bundle", required=True)
        p.add_argument(
            "--sha256", required=True, help="Digest preserved separately when the bundle was created"
        )
        if name == "restore":
            p.add_argument("--target", required=True)
    args = parser.parse_args()
    try:
        if args.command == "pack":
            result = pack(args.root, args.output)
        elif args.command == "restore":
            result = restore(args.bundle, args.sha256, args.target)
        else:
            manifest, payload = verified_payload(args.bundle, args.sha256)
            result = {"files": len(payload), **metadata(payload), "sha256": args.sha256}
        print(json.dumps(result, ensure_ascii=False))
    except (OSError, ValueError, KeyError, TypeError, StopIteration, SyntaxError, zipfile.BadZipFile):
        print(
            "Release operation failed; no services started or user data restored. Check paths, digest and archive.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
