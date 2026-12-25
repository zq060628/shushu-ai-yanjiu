"""Nonsecret, versioned identity for a discovery's actual execution conditions.

The digest detects drift; it is not an authenticity signature or a claim that a
scientific protocol is valid. Document versions are bound as retrieval resolves
them, not invented at enqueue time. Legacy execution is labelled explicitly.
"""

import hashlib
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlsplit

from .arxiv_query import QUERY_VERSION as ARXIV_VERSION
from .db import digest, now
from .discovery_schemas import DiscoveryInput
from .local_query import QUERY_VERSION as LOCAL_VERSION
from .semantic_query import QUERY_VERSION as SEMANTIC_VERSION

CONTRACT_VERSION = "discovery-execution-1"
FIELDS = (
    "request_schema_version",
    "protocol_version",
    "code_fingerprint",
    "model_config_fingerprint",
    "prompt_version",
    "source_policy_version",
    "input_fingerprint",
)


class ContractError(ValueError):
    def __init__(self, code, changed):
        super().__init__(code)
        self.code, self.changed = code, changed


@lru_cache(maxsize=1)
def code_fingerprint():
    package = Path(__file__).resolve().parent
    return digest({p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(package.glob("*.py"))})


@lru_cache(maxsize=1)
def prompt_version():
    package = Path(__file__).resolve().parent
    return "discovery-prompts-" + digest(
        {
            name: hashlib.sha256((package / name).read_bytes()).hexdigest()
            for name in ("discovery.py", "discovery_schemas.py", "model.py")
        }
    )


def make_contract(
    settings, project_id, request, intake, *, session, basis="enqueue", model_settings=None, source_settings=None
):
    # Configuration adapters depend on domain services; import at execution,
    # keeping the read-only projection free of a services/configuration cycle.
    from .model_config import for_project as model_for_project
    from .source_config import capabilities
    from .source_config import for_project as source_for_project

    if request.mode == "discover":
        model = model_settings if model_settings is not None else model_for_project(settings, project_id, session)
        endpoint = model.llm_base_url.rstrip("/")
        address = urlsplit(endpoint)
        if address.username or address.password or address.query or address.fragment:
            raise ContractError("execution_configuration_unavailable", ["model_config_fingerprint"])
        public_model = {
            "endpoint": endpoint,
            "model": model.llm_model,
            "input_price": model.llm_input_usd_per_million,
            "output_price": model.llm_output_usd_per_million,
        }
    else:
        public_model = {"mode": "collect", "model_used": False}
    active_sources = (
        source_settings if source_settings is not None else source_for_project(settings, project_id)
    )
    source_capabilities = capabilities(active_sources)
    public_policy = {
        "sources": {name: source_capabilities[name] for name in request.sources},
        "query_versions": {
            "local": LOCAL_VERSION,
            "arxiv": ARXIV_VERSION,
            "semantic_scholar": SEMANTIC_VERSION,
        },
        "counter_date_policy": "historical-prior-art-1",
    }
    value = dict(
        contract_version=CONTRACT_VERSION,
        basis=basis,
        recorded_at=now(),
        request_schema_version="discovery-input-" + digest(DiscoveryInput.model_json_schema()),
        protocol_version="bounded-discovery-1",
        code_fingerprint=code_fingerprint(),
        model_config_fingerprint=digest(public_model),
        prompt_version=prompt_version(),
        source_policy_version=digest(public_policy),
        public_configuration={"model": public_model, "source_policy": public_policy},
        input_fingerprint=digest({"request": request.model_dump(mode="json"), "intake": intake}),
        document_binding="resolved_during_execution",
    )
    value["fingerprint"] = digest(value)
    return value


def valid_contract(value):
    return (
        isinstance(value, dict)
        and value.get("contract_version") == CONTRACT_VERSION
        and value.get("basis") in {"enqueue", "claim_legacy"}
        and value.get("document_binding") == "resolved_during_execution"
        and isinstance(value.get("public_configuration"), dict)
        and digest(value["public_configuration"].get("model")) == value.get("model_config_fingerprint")
        and digest(value["public_configuration"].get("source_policy")) == value.get("source_policy_version")
        and all(isinstance(value.get(k), str) and bool(value[k]) for k in (*FIELDS, "recorded_at"))
        and value.get("fingerprint") == digest({k: v for k, v in value.items() if k != "fingerprint"})
    )


def check_contract(recorded, current):
    if not valid_contract(recorded):
        raise ContractError("execution_contract_invalid", ["execution_contract"])
    changed = [name for name in FIELDS if recorded[name] != current[name]]
    if changed:
        raise ContractError("execution_contract_changed", changed)


def contract_status(result):
    value = result.get("execution_contract")
    if value is None:
        return "legacy_unfrozen"
    if not valid_contract(value):
        return "invalid"
    check = result.get("execution_contract_check", {})
    return check.get("status", "recorded")
