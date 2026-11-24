"""Project-owner model configuration. Keys never enter API responses or job snapshots."""

import json
import os
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import getproxies
from uuid import UUID, uuid4

import httpx
from pydantic import Field, model_validator

from .schemas import StrictModel
from .services import DomainError

MODEL_FIELDS = {
    "llm_base_url",
    "llm_model",
    "llm_api_key",
    "llm_input_usd_per_million",
    "llm_output_usd_per_million",
}


class ModelEndpointBlocked(ValueError):
    """The deployment rejected a destination before any model request."""


def _team_base_url(value):
    parsed = urlsplit(value)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.port not in {None, 443}
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("invalid_team_model_base_url")
    return str(httpx.URL(value)).rstrip("/")


def approved_model_endpoint(settings, endpoint):
    if not settings.team_deployment:
        return endpoint
    try:
        normalized = _team_base_url(endpoint)
        approved = {_team_base_url(value) for value in settings.model_endpoint_allowlist}
    except (ValueError, httpx.InvalidURL):
        raise ModelEndpointBlocked("model_endpoint_not_allowed") from None
    if normalized not in approved:
        raise ModelEndpointBlocked("model_endpoint_not_allowed")
    return normalized


def approved_model_destination(settings, endpoint):
    from .acquisition import resolve_public

    endpoint = approved_model_endpoint(settings, endpoint)
    if any(getproxies().get(name) for name in ("https", "all")):
        raise ModelEndpointBlocked("model_endpoint_requires_direct_egress")
    try:
        return resolve_public(endpoint, allow_proxy_aliases=False)
    except (OSError, ValueError):
        raise ModelEndpointBlocked("model_endpoint_unavailable") from None


class ModelSettingsInput(StrictModel):
    base_url: str = Field(min_length=8, max_length=1000)
    model: str = Field(min_length=1, max_length=200)
    api_key: str = Field(default="", max_length=2000, repr=False)
    input_price: float = Field(ge=0, le=1000)
    output_price: float = Field(ge=0, le=1000)

    @model_validator(mode="after")
    def endpoint(self):
        parsed = urlsplit(self.base_url)
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("Base URL must not include credentials, query or fragment")
        if not parsed.hostname or parsed.scheme not in {"http", "https"}:
            raise ValueError("Expected an HTTP(S) model API base URL")
        if parsed.scheme == "http" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError("Use HTTPS for remote endpoints")
        return self


def config_path(settings, project_id):
    return Path(settings.model_config_dir) / (str(UUID(project_id)) + ".json")


def for_project(settings, project_id):
    path = config_path(settings, project_id)
    if not path.exists():
        return settings
    value = json.loads(path.read_text(encoding="utf-8"))
    return settings.model_copy(update={key: value[key] for key in MODEL_FIELDS if key in value})


def public_status(settings, project_id):
    current = for_project(settings, project_id)
    ready = bool(
        current.llm_base_url
        and current.llm_model
        and current.llm_api_key
        and current.llm_input_usd_per_million is not None
        and current.llm_output_usd_per_million is not None
    )
    reason = None
    if ready and current.team_deployment:
        try:
            approved_model_endpoint(current, current.llm_base_url)
        except ModelEndpointBlocked as error:
            ready, reason = False, str(error)
    return dict(
        configured=ready,
        **({"blocked_reason": reason} if reason else {}),
        base_url=current.llm_base_url,
        model=current.llm_model,
        has_key=bool(current.llm_api_key),
        input_price=current.llm_input_usd_per_million,
        output_price=current.llm_output_usd_per_million,
    )


def save_config(settings, project_id, value):
    current = for_project(settings, project_id)
    endpoint = value.base_url.rstrip("/")
    if settings.team_deployment:
        try:
            endpoint = approved_model_endpoint(settings, endpoint)
            approved_model_destination(settings, endpoint)
        except ModelEndpointBlocked as error:
            raise DomainError(str(error), 422) from error
    key = value.api_key
    if not key and endpoint == current.llm_base_url.rstrip("/"):
        key = current.llm_api_key
    if not key and urlsplit(endpoint).hostname in {"localhost", "127.0.0.1", "::1"}:
        key = "local"
    if not key:
        raise DomainError("model_key_required", 422)
    path = config_path(settings, project_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{uuid4().hex}.tmp")
    data = dict(
        llm_base_url=endpoint,
        llm_model=value.model,
        llm_api_key=key,
        llm_input_usd_per_million=value.input_price,
        llm_output_usd_per_million=value.output_price,
    )
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(data, stream)
    os.replace(tmp, path)
    return public_status(settings, project_id)
