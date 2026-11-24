"""Project-scoped retrieval credentials; only presence flags leave the server."""

import json
import os
from pathlib import Path
from uuid import UUID, uuid4

from pydantic import Field

from .schemas import StrictModel


class SourceSettingsInput(StrictModel):
    # Omitted/null retains the current value; empty string clears a project override.
    openalex_api_key: str | None = Field(default=None, max_length=2000, repr=False)
    semantic_scholar_api_key: str | None = Field(default=None, max_length=2000, repr=False)
    github_token: str | None = Field(default=None, max_length=2000, repr=False)
    brave_api_key: str | None = Field(default=None, max_length=2000, repr=False)


def config_path(settings, project_id):
    return Path(settings.source_config_dir) / (str(UUID(project_id)) + ".json")


def for_project(settings, project_id):
    path = config_path(settings, project_id)
    if not path.exists():
        return settings
    data = json.loads(path.read_text(encoding="utf-8"))
    return settings.model_copy(
        update={k: v for k, v in data.items() if k in SourceSettingsInput.model_fields}
    )


def capabilities(active):
    """Describe the supplied settings snapshot, without re-reading its file."""
    return {
        "local": "available",
        "arxiv": "available",
        "openalex": "configured" if active.openalex_api_key else "anonymous",
        "semantic_scholar": "configured" if active.semantic_scholar_api_key else "anonymous",
        "github": "configured" if active.github_token else "anonymous",
        "github_issues": "configured" if active.github_token else "anonymous",
        "web": "configured" if active.brave_api_key else "not_configured",
    }


def public_status(settings, project_id):
    active = for_project(settings, project_id)
    return {
        "has_key": {k: bool(getattr(active, k)) for k in SourceSettingsInput.model_fields},
        "sources": capabilities(active),
        "connection_tested": False,
    }


def save_config(settings, project_id, value):
    path = config_path(settings, project_id)
    data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    data.update({k: v.strip() for k, v in value.model_dump().items() if v is not None})
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{uuid4().hex}.tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(data, stream)
    os.replace(tmp, path)
    return public_status(settings, project_id)
