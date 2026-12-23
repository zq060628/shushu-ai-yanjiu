"""Connections and model catalogs shared by projects of a single owner."""

import json
import os
import re
from base64 import urlsafe_b64encode
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import getproxies
from uuid import UUID, uuid4

import httpx
from pydantic import Field, model_validator
from sqlalchemy import func, select

from .db import Membership
from .model_catalog import BUDGET_REFERENCE, PROVIDERS, RATES, fetch_models, provider_for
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


class ModelKeyInput(StrictModel):
    provider: str = "deepseek"
    api_key: str = Field(min_length=1, max_length=2000, repr=False)
    profile_id: str | None = Field(default=None, max_length=1024)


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


def _profiles(settings, project_id, session):
    owners = session.scalars(select(Membership.actor_id).where(
        Membership.project_id == project_id, Membership.role == "owner"
    )).all()
    # Only a sole owner may manage a profile that affects their other projects.
    shared = len(owners) == 1
    target = config_path(settings, owners[0] if shared else project_id)
    source = target
    if shared and not target.exists() and target.parent.is_dir():
        # Read the latest legacy configuration without moving or duplicating secrets.
        owned = session.scalars(
            select(Membership.project_id).where(Membership.role == "owner")
            .group_by(Membership.project_id)
            .having(func.count() == 1, func.min(Membership.actor_id) == owners[0])
        )
        paths = (config_path(settings, identifier) for identifier in owned)
        source = max((path for path in paths if path.is_file()), default=target,
                     key=lambda path: (path.stat().st_mtime_ns, path.name))
    if source.exists():
        value = json.loads(source.read_text(encoding="utf-8"))
        if "profiles" in value:
            # Older files stored the selected DeepSeek variant without a catalog.
            active = value["active"]
            connection, _, model = active.partition(":")
            data = value["profiles"][connection]
            if model and "models" not in data and model in RATES["deepseek"]:
                data["models"] = [{"id": data["llm_model"]}, {"id": model}]
            return target, shared, value["profiles"], active
        return target, shared, {"default": value}, "default"
    if settings.llm_base_url or settings.llm_model:
        # Inherited settings stay in the deployment environment.
        return target, shared, {"default": {}}, "default"
    return target, shared, {}, None


def _choice_id(connection, primary, model):
    # Model IDs can contain slashes. Keep those out of the profile route.
    if model == primary:
        return connection
    suffix = model if re.fullmatch(r"[a-zA-Z0-9._-]+", model) else "~" + urlsafe_b64encode(model.encode()).decode().rstrip("=")
    return connection + ":" + suffix


def _choices(settings, profiles):
    choices = {}
    for identifier, data in profiles.items():
        connection = {key: data.get(key, getattr(settings, key)) for key in MODEL_FIELDS}
        provider = provider_for(connection["llm_base_url"])
        primary = connection["llm_model"]
        models = data.get("models") or [{"id": primary}]
        for item in models:
            model = item["id"]
            rates = item.get("rates") or RATES.get(provider, {}).get(model)
            if model == primary and not item.get("rates") and connection["llm_input_usd_per_million"] is not None:
                rates = (connection["llm_input_usd_per_million"], connection["llm_output_usd_per_million"])
            choice = {**connection, "llm_model": model, "name": item.get("name"), "provider": provider,
                      "cached": bool(data.get("catalog_synced")), "estimated": not rates and bool(data.get("models"))}
            if rates or data.get("models"):
                choice["llm_input_usd_per_million"], choice["llm_output_usd_per_million"] = rates or BUDGET_REFERENCE
            choices[_choice_id(identifier, primary, model)] = choice
    return choices


def _selected(choices, identifier):
    if identifier not in choices:
        raise DomainError("model_profile_not_found", 404)
    return choices[identifier]


def _configured(settings, choice):
    return settings.model_copy(update={key: choice[key] for key in MODEL_FIELDS})


def for_project(settings, project_id, session, *, profile_id=None):
    _, _, profiles, active = _profiles(settings, project_id, session)
    selected = profile_id or active
    if not selected:
        return settings
    key = selected.split(":", 1)[0]
    if key not in profiles:
        raise DomainError("model_profile_not_found", 404)
    return _configured(settings, _selected(_choices(settings, {key: profiles[key]}), selected))


def public_status(settings, project_id, session, *, include_profiles=False):
    _, shared, profiles, active = _profiles(settings, project_id, session)
    choices = _choices(settings, profiles)
    choice = choices.get(active)
    current = _configured(settings, choice) if choice else settings
    ready = bool(
        choice and current.llm_base_url and current.llm_model and current.llm_api_key
        and current.llm_input_usd_per_million is not None and current.llm_output_usd_per_million is not None
    )
    reason = None
    if ready and current.team_deployment:
        try:
            approved_model_endpoint(current, current.llm_base_url)
        except ModelEndpointBlocked as error:
            ready, reason = False, str(error)
    status = dict(
        configured=ready, shared=shared, active_profile=active,
        **({"blocked_reason": reason} if reason else {}),
        base_url=current.llm_base_url if choice else "",
        model=current.llm_model if choice else "",
        name=choice.get("name") if choice else None,
        has_key=bool(choice and current.llm_api_key),
        input_price=current.llm_input_usd_per_million if choice else None,
        output_price=current.llm_output_usd_per_million if choice else None,
        estimated=bool(choice and choice["estimated"]),
    )
    if include_profiles:
        status["providers"] = {key: name for key, (name, _) in PROVIDERS.items()}
        status["profiles"] = [
            dict(id=identifier, connection=identifier.split(":", 1)[0], model=item["llm_model"],
                 name=item["name"], provider=item["provider"], base_url=item["llm_base_url"],
                 cached=item["cached"], estimated=item["estimated"])
            for identifier, item in choices.items()
        ]
    return status


def _write_profiles(path, profiles, active):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{uuid4().hex}.tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump({"active": active, "profiles": profiles}, stream)
    os.replace(tmp, path)


def refresh_models(settings, project_id, identifier, session):
    path, _, profiles, active = _profiles(settings, project_id, session)
    if identifier not in profiles:
        raise DomainError("model_profile_not_found", 404)
    data = profiles[identifier]
    configured = settings.model_copy(update={key: data[key] for key in MODEL_FIELDS if key in data})
    models = fetch_models(configured, provider_for(configured.llm_base_url))
    # The request can outlast a model switch in another browser tab.
    path, _, profiles, active = _profiles(settings, project_id, session)
    if profiles.get(identifier) != data:
        raise DomainError("model_profile_changed", 409)
    profiles[identifier] = {**data, "models": models, "catalog_synced": True}
    _write_profiles(path, profiles, active)
    return public_status(settings, project_id, session, include_profiles=True)


def save_config(settings, project_id, value, session):
    path, _, profiles, active = _profiles(settings, project_id, session)
    choices = _choices(settings, profiles)
    if isinstance(value, ModelKeyInput):
        if value.provider not in PROVIDERS:
            raise DomainError("model_provider_unknown", 422)
        identifier = value.profile_id.split(":", 1)[0] if value.profile_id else uuid4().hex
        previous = profiles.get(identifier)
        existing = _selected(choices, value.profile_id) if value.profile_id else None
        if existing and existing["provider"] != value.provider:
            raise DomainError("model_provider_mismatch", 422)
        endpoint = existing["llm_base_url"] if existing else PROVIDERS[value.provider][1]
        configured = settings.model_copy(update={"llm_base_url": endpoint, "llm_api_key": value.api_key})
        models = fetch_models(configured, value.provider)
        ids = [item["id"] for item in models]
        preferred = existing["llm_model"] if existing else None
        selected = preferred if preferred in ids else next(
            (model for model in ids if model in RATES.get(value.provider, {})), ids[0])
        path, _, profiles, active = _profiles(settings, project_id, session)
        if profiles.get(identifier) != previous:
            raise DomainError("model_profile_changed", 409)
        data = dict(previous or {}, llm_base_url=endpoint, llm_api_key=value.api_key, models=models, catalog_synced=True)
        data.setdefault("llm_model", selected)
        # Never inherit billing rates from an unrelated deployment default.
        if not previous:
            data.update(llm_input_usd_per_million=None, llm_output_usd_per_million=None)
        active = _choice_id(identifier, data["llm_model"], selected)
    else:
        current = _configured(settings, _selected(choices, active)) if active else settings
        identifier = active.split(":")[0] if active else uuid4().hex
        endpoint = value.base_url.rstrip("/")
        key = value.api_key
        if not key and endpoint == current.llm_base_url.rstrip("/"):
            key = current.llm_api_key
        if not key and urlsplit(endpoint).hostname in {"localhost", "127.0.0.1", "::1"}:
            key = "local"
        if not key:
            raise DomainError("model_key_required", 422)
        data = dict(llm_base_url=endpoint, llm_model=value.model, llm_api_key=key,
                    llm_input_usd_per_million=value.input_price,
                    llm_output_usd_per_million=value.output_price)
        active = identifier
        if settings.team_deployment:
            try:
                approved_model_destination(settings, endpoint)
            except ModelEndpointBlocked as error:
                raise DomainError(str(error), 422) from error
    profiles[identifier] = data
    _write_profiles(path, profiles, active)
    return public_status(settings, project_id, session, include_profiles=True)


def select_profile(settings, project_id, profile_id, session, *, remove=False):
    path, _, profiles, active = _profiles(settings, project_id, session)
    selected = _selected(_choices(settings, profiles), profile_id)
    if remove:
        identifier = profile_id.split(":")[0]
        if identifier == active.split(":")[0]:
            raise DomainError("model_profile_in_use", 409)
        del profiles[identifier]
    else:
        if settings.team_deployment:
            try:
                approved_model_endpoint(settings, selected["llm_base_url"])
            except ModelEndpointBlocked as error:
                raise DomainError(str(error), 422) from error
        active = profile_id
    _write_profiles(path, profiles, active)
    return public_status(settings, project_id, session, include_profiles=True)
