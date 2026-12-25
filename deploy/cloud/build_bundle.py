"""Package the current cloud deployment source without local data or credentials."""
import argparse
import hashlib
import io
import json
import os
import stat
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FILES = (
    'Dockerfile', '.dockerignore', 'pyproject.toml', 'uv.lock', 'alembic.ini',
    'compose.team.yaml', 'compose.team.tls.yaml', 'compose.team.restored.yaml',
    'README.md', '多智能体科研空白发现方案.md', 'scripts/backup_assets.py',
)
FOLDERS = ('src', 'migrations', 'vendor', 'deploy')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def plain(path):
    for ancestor in (path, *path.parents):
        if ancestor == ROOT.parent:
            break
        attrs = ancestor.lstat()
        if stat.S_ISLNK(attrs.st_mode) or getattr(attrs, 'st_file_attributes', 0) & 0x400:
            raise ValueError('Linked deployment source refused')


def build(output):
    paths = [ROOT / name for name in FILES]
    for name in FOLDERS:
        for base, directories, names in os.walk(ROOT / name, followlinks=False):
            directories[:] = [d for d in directories if d != '__pycache__' and not d.startswith('.')]
            for directory in directories:
                plain(Path(base) / directory)
            paths.extend(Path(base) / n for n in names if not n.endswith(('.pyc', '.pyo')))
    payload = {}
    for path in sorted(set(paths)):
        plain(path)
        name = path.relative_to(ROOT).as_posix()
        if path.suffix.lower() in {'.key', '.pem', '.token'} or path.name == '.env':
            raise ValueError('Private file refused')
        payload[name] = path.read_bytes()
    manifest = {
        'format': 'shushu-cloud-source-1',
        'files': {name: {'bytes': len(data), 'sha256': digest(data)} for name, data in payload.items()},
        'local_database_included': False,
        'local_credentials_included': False,
    }
    if not output.name.endswith('.tar.gz'):
        raise ValueError('Deployment bundle must end in .tar.gz')
    receipt_path = output.with_name(output.name.removesuffix('.tar.gz') + '.manifest.json')
    output.parent.mkdir(exist_ok=True)
    if output.exists() or receipt_path.exists():
        raise FileExistsError('Existing deployment bundle or receipt cannot be overwritten')
    with output.open('xb') as stream, tarfile.open(fileobj=stream, mode='w:gz') as archive:
        content = payload | {'cloud-bundle-manifest.json': json.dumps(manifest, indent=2).encode()}
        for name, data in content.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            entry.mode = 0o644
            entry.uid = entry.gid = 0
            archive.addfile(entry, io.BytesIO(data))
    with tarfile.open(output, 'r:gz') as archive:
        if set(archive.getnames()) != set(payload) | {'cloud-bundle-manifest.json'}:
            raise ValueError('Cloud bundle inventory mismatch')
        for name, data in payload.items():
            if archive.extractfile(name).read() != data or (ROOT / name).read_bytes() != data:
                raise ValueError('Cloud bundle payload mismatch')
    receipt = {
        'archive': output.name, 'sha256': digest(output.read_bytes()),
        'files': len(payload), 'bytes': output.stat().st_size,
        'verified': True, 'local_database_included': False, 'local_credentials_included': False,
    }
    with receipt_path.open('x', encoding='utf-8') as stream:
        json.dump({'receipt': receipt, **manifest}, stream, ensure_ascii=False, indent=2)
    print(json.dumps(receipt, ensure_ascii=False))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT / 'dist/shushu-cloud-current.tar.gz')
    build(parser.parse_args().output)
