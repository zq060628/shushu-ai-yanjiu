"""Identifier-based citation expansion. One page/request; no title identity inference."""

import json
import re
from urllib.parse import quote, urlencode

import httpx

from .db import digest, now
from .providers import SearchResult, acquisition_error
from .schemas import DocumentInput
from .source_identity import identifier_audit


def citation_seed(document):
    if document.content.get("kind") not in {"paper", "technical_report"}:
        return None
    if identifier_audit(document.content, document.external_id)["status"] == "conflict":
        return None
    external = document.external_id
    if re.fullmatch(r"https://openalex.org/W\d+|s2:[a-fA-F0-9]{40}", external):
        return external
    arxiv = document.content.get("arxiv_id") or (external[6:] if external.startswith("arxiv:") else "")
    if re.fullmatch(r"(?:\d{4}\.\d{4,5}|[a-zA-Z.-]+/\d{7})(?:v\d+)?", arxiv):
        return "arxiv:" + re.sub(r"v\d+$", "", arxiv)
    doi = re.sub(r"^https?://(?:dx\.)?doi.org/", "", document.content.get("doi") or "", flags=re.I)
    if re.fullmatch(r"10\.\d{4,9}/\S+", doi):
        return "doi:" + doi
    return None


def semantic_citations(acquisition, seed, direction, limit, offset=0):
    identifier = (
        seed[3:]
        if re.fullmatch(r"s2:[a-fA-F0-9]{40}", seed)
        else "ARXIV:" + seed[6:]
        if re.fullmatch(r"arxiv:(?:\d{4}\.\d{4,5}|[a-zA-Z.-]+/\d{7})", seed)
        else "DOI:" + seed[4:]
        if re.fullmatch(r"doi:10\.\d{4,9}/\S+", seed)
        else None
    )
    if (
        identifier is None
        or direction not in {"references", "citations"}
        or type(offset) is not int
        or offset < 0
    ):
        return SearchResult("citation_identifier_missing", details={"direction": direction})
    limit = min(max(limit, 1), 15)
    fields = "title,abstract,url,publicationDate,year,externalIds,authors,openAccessPdf,publicationTypes"
    url = "https://api.semanticscholar.org/graph/v1/paper/" + quote(identifier, safe="") + "/" + direction
    url += "?" + urlencode({"fields": fields, "offset": offset, "limit": limit})
    details = dict(
        source="citation_chain",
        provider="semantic_scholar",
        seed=seed,
        direction=direction,
        url=url,
        offset=offset,
        limit=limit,
        date_semantics="provider citation graph; stage date filtering applied after retrieval",
    )
    headers = {"User-Agent": "ResearchOpportunityLedger/0.3"}
    if acquisition.settings.semantic_scholar_api_key:
        headers["x-api-key"] = acquisition.settings.semantic_scholar_api_key
    try:
        raw, _, audit = acquisition.fetch(url, headers)
        details.update(audit)
        details.pop("location", None)
        if audit["http_status"] != 200:
            return SearchResult(
                "rate_limited" if audit["http_status"] in {403, 429} else "http_error", details=details
            )
        payload = json.loads(raw)
        rows = payload["data"]
        if not isinstance(rows, list):
            raise ValueError("invalid_citation_rows")
        docs, missing, undated, invalid = [], 0, 0, 0
        field = "citedPaper" if direction == "references" else "citingPaper"
        for edge in rows[:limit]:
            item = edge.get(field) if isinstance(edge, dict) else None
            if (
                not isinstance(item, dict)
                or not re.fullmatch(r"[a-fA-F0-9]{40}", item.get("paperId") or "")
                or not item.get("title")
            ):
                invalid += 1
                continue
            if not item.get("abstract"):
                missing += 1
                continue
            if not item.get("publicationDate"):
                undated += 1  # Preserve metadata without inventing January 1 from a year.
            external = item.get("externalIds") or {}
            docs.append(
                DocumentInput(
                    title=item["title"],
                    url=item.get("url") or "https://www.semanticscholar.org/paper/" + item["paperId"],
                    external_id="s2:" + item["paperId"],
                    version="citation:" + digest({"item": item, "seed": seed, "direction": direction})[:24],
                    published_on=item.get("publicationDate"),
                    text=item["abstract"],
                    text_kind="abstract",
                    kind="technical_report" if "Report" in (item.get("publicationTypes") or []) else "paper",
                    doi=external.get("DOI"),
                    arxiv_id=external.get("ArXiv"),
                    authors=[a.get("name", "") for a in item.get("authors", [])][:200],
                    full_text_url=(item.get("openAccessPdf") or {}).get("url") or None,
                    license_note="Semantic Scholar citation metadata; publisher full-text rights apply",
                    provenance={
                        "source": "semantic_scholar",
                        "citation_seed": seed,
                        "citation_direction": direction,
                        "citation_source_url": url,
                        "retrieved_at": now(),
                        "raw_sha256": audit.get("raw_sha256"),
                    },
                )
            )
        details.update(
            returned=len(docs),
            returned_edges=len(rows),
            next_offset=payload.get("next"),
            total_available=None,
            truncated=payload.get("next") is not None or len(rows) > limit,
            missing_abstract_count=missing,
            unknown_date_count=undated,
            invalid_edge_count=invalid,
        )
        following = payload.get("next")
        if following is not None and (type(following) is not int or following <= offset):
            details["pagination_error"] = "invalid_or_nonadvancing_offset"
        return SearchResult("succeeded", docs, details)
    except (ValueError, KeyError, TypeError, OSError) as error:
        return acquisition_error(error, details)
    except httpx.HTTPError:
        return SearchResult("network_error", details=details)


def citation_pages(acquisition, seed, limit, max_pages, fetch, audit, *, directions=("references", "citations")):
    """Alternate directions so one large reference list cannot consume both budgets."""
    active = {direction: {"offset": 0, "previous": None} for direction in directions}
    for page in range(1, max_pages + 1):
        for direction, cursor in list(active.items()):

            def acquire(page=page, direction=direction, offset=cursor["offset"]):
                if page == 1:
                    return acquisition.citations(seed, direction, limit)
                return acquisition.citations(
                    seed, direction, limit, page=page, offset=offset
                )

            status, details, index = fetch(direction, page, cursor["offset"], acquire)
            previous = cursor["previous"]
            success = status == "succeeded"
            if success and previous is not None:
                audit(previous, pagination_followed_by_attempt_index=index)
            if not success:
                audit(index, citation_stop_reason=status)
                del active[direction]
                continue
            following = details.get(
                "next_page" if seed.startswith("https://openalex.org/") else "next_offset"
            )
            reason = (
                "invalid_continuation"
                if details.get("pagination_error")
                else "end_of_results"
                if not details.get("truncated")
                else "invalid_continuation"
                if type(following) is not int
                or following <= (page if seed.startswith("https://openalex.org/") else cursor["offset"])
                else "page_limit"
                if page == max_pages
                else None
            )
            if reason:
                audit(index, citation_stop_reason=reason)
                del active[direction]
            else:
                cursor.update(
                    offset=following if not seed.startswith("https://openalex.org/") else 0,
                    previous=index,
                )
        if not active:
            break
