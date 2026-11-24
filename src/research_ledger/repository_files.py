"""Conservative file-kind classification, never a claim that code was executed."""

from pathlib import PurePosixPath

CODE_SUFFIXES = {
    ".py",
    ".js",
    ".jsx",
    ".ts",
    ".tsx",
    ".rs",
    ".go",
    ".cpp",
    ".cc",
    ".c",
    ".h",
    ".java",
    ".jl",
    ".r",
    ".sh",
    ".sql",
}
DOCUMENT_SUFFIXES = {".md", ".rst", ".txt", ".toml", ".yaml", ".yml", ".json"}


def repository_file_kind(path):
    return "source_code" if PurePosixPath(path).suffix.lower() in CODE_SUFFIXES else "project_document"


def sample_repository_files(files, limit=2):
    eligible = [
        f
        for f in files
        if f.get("size", 0) <= 200000
        and PurePosixPath(f["path"]).suffix.lower() in CODE_SUFFIXES | DOCUMENT_SUFFIXES
        and PurePosixPath(f["path"]).name.lower() not in {"readme.md", "readme.rst", "readme.txt"}
    ]
    return sorted(
        eligible, key=lambda f: (repository_file_kind(f["path"]) != "source_code", f["path"].casefold())
    )[:limit]
