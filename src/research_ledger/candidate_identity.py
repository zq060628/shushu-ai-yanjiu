"""Conservative exact-body deduplication, never semantic novelty judgment."""

import json

from pydantic import ValidationError

from .schemas import CandidateInput


def candidate_identity(content):
    try:
        body = CandidateInput.model_validate(
            {k: v for k, v in content.items() if k in CandidateInput.model_fields}
        )
    except ValidationError:
        return None

    def normalized(value):
        if isinstance(value, str):
            return " ".join(value.split())
        if isinstance(value, list):
            return [normalized(v) for v in value]
        if isinstance(value, dict):
            return {k: normalized(v) for k, v in value.items()}
        return value

    # Keep punctuation, case, numeric thresholds, all six facets, and experiment
    # details. A changed condition must not disappear merely because claims match.
    return json.dumps(normalized(body.model_dump(exclude={"title"})), sort_keys=True, ensure_ascii=False)
