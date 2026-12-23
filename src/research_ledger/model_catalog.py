"""Provider model directories for the workbench's Chat Completions client."""

import math

import httpx

from .services import DomainError

# Keys are sent only to the service selected by the owner. Model metadata
# (including pagination) must never be allowed to select a destination.
PROVIDERS = {
    "deepseek": ("DeepSeek", "https://api.deepseek.com"),
    "openai": ("OpenAI", "https://api.openai.com/v1"),
    "anthropic": ("Anthropic", "https://api.anthropic.com/v1"),
    "gemini": ("Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai"),
    "dashscope": ("阿里云百炼（北京）", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
    "siliconflow": ("硅基流动（中国）", "https://api.siliconflow.cn/v1"),
    "moonshot": ("月之暗面 Kimi（中国）", "https://api.moonshot.cn/v1"),
    "openrouter": ("OpenRouter", "https://openrouter.ai/api/v1"),
}

# Reference USD per million input/output tokens, not a list of model choices.
# https://api-docs.deepseek.com/quick_start/pricing/ (peak, cache miss)
# https://developers.openai.com/api/docs/pricing
# https://platform.claude.com/docs/en/about-claude/pricing
RATES = {
    "deepseek": {"deepseek-flash": (0.30, 1.20), "deepseek-v4-pro": (1.32, 3.96)},
    "openai": {
        "gpt-4.1-mini": (0.4, 1.6), "gpt-4.1": (2, 8), "gpt-4o-mini": (0.15, 0.6),
        "gpt-5-mini": (0.25, 2), "gpt-5-nano": (0.05, 0.4),
        "gpt-5": (1.25, 10), "gpt-5.4-mini": (0.75, 4.5),
    },
    "anthropic": {
        "claude-haiku-4-5": (1, 5), "claude-sonnet-4-6": (3, 15), "claude-opus-4-6": (5, 25),
    },
    "gemini": {"gemini-2.5-flash": (0.3, 2.5), "gemini-2.5-flash-lite": (0.1, 0.4)},
}
# For models with no published rate in the catalog, show the reservation
# assumption to the user. Do not silently charge at zero or reuse another key's rate.
BUDGET_REFERENCE = (3.0, 15.0)


def provider_for(base_url):
    url = base_url.rstrip("/")
    if url == "https://api.deepseek.com/v1":
        return "deepseek"
    return next((key for key, (_, base) in PROVIDERS.items() if base == url), None)


def _text_model(row, model):
    modalities = row.get("output_modalities") or (row.get("architecture") or {}).get("output_modalities")
    if modalities and "text" not in modalities:
        return False
    endpoints = row.get("endpoints")
    if endpoints and not any(str(path).endswith("/chat/completions") for path in endpoints):
        return False
    name = model.lower()
    return not (name.startswith(("dall-e", "tts-", "whisper-", "sora-", "babbage-", "davinci-", "text-davinci-"))
                or any(part in name for part in (
                    "embedding", "embed-", "rerank", "moderation", "transcribe", "realtime",
                    "audio", "image-gen", "gpt-image", "-tts", "imagen-", "veo-", "-codex",
                    "computer-use", "deep-research", "search-preview", "-pro-preview-image",
                )))


def _entry(row, provider):
    model = row.get("id") or row.get("model")
    if not isinstance(model, str) or not model.strip() or not _text_model(row, model):
        return None
    name = row.get("display_name") or row.get("name")
    entry = {"id": model}
    if isinstance(name, str) and name.strip() and name != model:
        entry["name"] = name
    pricing = row.get("pricing")
    if provider == "openrouter" and isinstance(pricing, dict):
        try:
            rates = [float(pricing[key]) * 1_000_000 for key in ("prompt", "completion")]
            if all(math.isfinite(rate) and 0 <= rate <= 1000 for rate in rates):
                entry["rates"] = rates
        except (KeyError, ValueError, TypeError):
            pass
    return entry


def fetch_models(settings, provider, *, transport=None):
    from .model import chat_client, model_transport
    from .model_config import ModelEndpointBlocked

    if not provider or provider_for(settings.llm_base_url) != provider:
        raise DomainError("model_provider_unknown", 422)
    url = settings.llm_base_url.rstrip("/") + "/models"
    headers = {"Authorization": "Bearer " + settings.llm_api_key}
    params = {}
    if provider == "anthropic":
        headers = {"x-api-key": settings.llm_api_key, "anthropic-version": "2023-06-01"}
        params["limit"] = 100
    elif provider == "siliconflow":
        params["sub_type"] = "chat"
    elif provider == "openrouter":
        url += "/user"
    elif provider == "dashscope":
        url = "https://dashscope.aliyuncs.com/api/v1/models"
        params.update(capabilities="TG", page_no=1, page_size=50)
    found = {}
    try:
        transport = model_transport(settings, transport)
        with chat_client(15, transport, not settings.team_deployment) as client:
            while True:
                response = client.get(url, headers=headers, params=params)
                if response.status_code in (401, 403):
                    raise DomainError("model_directory_denied", 422)
                if response.status_code == 429:
                    raise DomainError("model_directory_limited", 429)
                response.raise_for_status()
                payload = response.json()
                output = payload.get("output") if provider == "dashscope" else payload
                rows = output["models"] if provider == "dashscope" else output["data"]
                if not isinstance(rows, list):
                    raise ValueError("invalid_model_directory")
                for row in rows:
                    item = _entry(row, provider)
                    if item:
                        found[item["id"]] = item
                if provider == "dashscope" and rows and output.get("total", 0) > params["page_no"] * output["page_size"]:
                    params["page_no"] += 1
                elif provider == "anthropic" and payload.get("has_more") and payload["last_id"] != params.get("after_id"):
                    params["after_id"] = payload["last_id"]
                elif provider == "gemini" and payload.get("nextPageToken") and payload["nextPageToken"] != params.get("pageToken"):
                    params["pageToken"] = payload["nextPageToken"]
                else:
                    break
    except ModelEndpointBlocked as error:
        raise DomainError(str(error), 422) from error
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, KeyError, AttributeError, TypeError):
        raise DomainError("model_directory_unavailable", 424) from None
    if not found:
        raise DomainError("model_directory_empty", 422)
    return list(found.values())
