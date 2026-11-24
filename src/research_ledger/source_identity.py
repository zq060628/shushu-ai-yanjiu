"""Detect explicit identifier contradictions; never infer work identity from a title.

Absence of a contradiction is not bibliographic verification. Journal and arXiv
identifiers are separate families, except arXiv's own DataCite DOI alias.
"""

import re
from urllib.parse import unquote, urlsplit

DOI = re.compile(r"10\.\d{4,9}/[^\s?#]+", re.I)
ARXIV = re.compile(r"(?:\d{4}\.\d{4,5}|[a-zA-Z.-]+/\d{7})(?:v\d+)?")


def explicit_identifier(value):
    if not isinstance(value, str):
        return None
    value = value.strip()
    if value.lower().startswith(("https://", "http://")):
        try:
            parsed = urlsplit(value)
        except ValueError:
            return None
        if parsed.username or parsed.password:
            return None
        host, path = parsed.hostname, unquote(parsed.path)
        if host in {"doi.org", "dx.doi.org"}:
            value = path.lstrip("/")
        elif host in {"arxiv.org", "export.arxiv.org"} and path.startswith(("/abs/", "/pdf/")):
            value = "arxiv:" + path[5:].removesuffix(".pdf")
        elif host == "drops.dagstuhl.de" and path.startswith("/entities/document/"):
            value = path[len("/entities/document/") :]
        elif host == "drops.dagstuhl.de" and path.startswith("/storage/"):
            filename = path.rsplit("/", 1)[-1]
            if not re.fullmatch(r"(?:LIPIcs|OASIcs|DagRep|DagMan)\.[A-Za-z0-9.-]+\.pdf", filename):
                return None
            value = "10.4230/" + filename[:-4]
        else:
            return None
    value = re.sub(r"^doi:\s*", "", value, flags=re.I)
    if DOI.fullmatch(value):
        normalized = value.casefold()
        if normalized.startswith("10.48550/arxiv."):
            normalized = re.sub(r"v\d+$", "", normalized)
        return "doi", normalized
    value = re.sub(r"^arxiv:\s*", "", value, flags=re.I)
    if ARXIV.fullmatch(value):
        return "arxiv", re.sub(r"v\d+$", "", value).casefold()
    return None


def identifier_audit(source, external_id=None):
    observations = {"doi": {}, "arxiv": {}}
    if source.get("kind") in {None, "paper", "technical_report"}:
        for field in ("doi", "arxiv_id", "external_id", "url", "full_text_url"):
            value = external_id if field == "external_id" and external_id is not None else source.get(field)
            identifier = explicit_identifier(value)
            if identifier is None:
                continue
            family, normalized = identifier
            observations[family].setdefault(normalized, []).append(field)
            if family == "doi" and normalized.startswith("10.48550/arxiv."):
                alias = explicit_identifier("arxiv:" + normalized[len("10.48550/arxiv.") :])
                if alias:
                    observations["arxiv"].setdefault(alias[1], []).append(field)
    conflicts = [
        {"family": family, "identifiers": values}
        for family, values in observations.items()
        if len(values) > 1
    ]
    return {
        "version": "explicit-source-identifiers-v1",
        "status": "conflict" if conflicts else "no_conflict_detected",
        "conflicts": conflicts,
        "bibliographic_identity_verified": False,
        "title_checked": False,
    }


def document_identity_view(row):
    """Derive a current check without altering stored metadata or its index hash."""
    return {**row, "identity_check": identifier_audit(row["content"], row.get("external_id"))}
