"""One bounded Semantic Scholar HTTP request; native cursors never hide retries.

Bulk has no limit/offset parameters: it returns up to1000 items. Selection omitted
by the caller's smaller cap remains an explicit gap even if a token is followed.
"""

import re
from datetime import date

import httpx

from .arxiv_query import QueryError
from .db import digest, now
from .model import chat_client
from .providers import SearchResult
from .schemas import DocumentInput, SemanticScholarCursor
from .semantic_query import QUERY_VERSION, interpret_query, query_fingerprint

FIELDS = "title,abstract,url,publicationDate,year,externalIds,authors,openAccessPdf,publicationTypes"
BASE_URL = "https://api.semanticscholar.org/graph/v1/paper/search"


def search_semantic(settings, transport, query, protocol, details):
    details = {**details, "adapter_version": "0.4", "query_interpretation_version": QUERY_VERSION}
    try:
        mode, compiled = interpret_query(query, as_keywords=protocol.semantic_scholar_plain_text)
        fingerprint = query_fingerprint(mode, compiled, protocol)
        cursor = protocol.semantic_scholar_cursor
        if cursor and (cursor.mode != mode or cursor.query_hash != fingerprint or cursor.page != protocol.page):
            raise QueryError("continuation_context_mismatch")
        if mode == "bulk_boolean" and protocol.page > 1 and cursor is None:
            raise QueryError("continuation_required")
    except QueryError as error:
        return SearchResult(
            "invalid_query", details={**details, "query_error": str(error), "request_sent": False}
        )
    bulk = mode == "bulk_boolean"
    params = {
        "query": compiled,
        "publicationDateOrYear": f"{protocol.date_from}:{protocol.date_to}",
        "fields": FIELDS,
    }
    if bulk:
        url = BASE_URL + "/bulk"
        params["sort"] = "paperId:asc"
        if cursor:
            params["token"] = cursor.token
        offset = 0
    else:
        url = BASE_URL
        offset = cursor.offset if cursor else (protocol.page - 1) * protocol.max_results_per_query
        params.update(offset=offset, limit=protocol.max_results_per_query)
    details.update(
        endpoint=url, parameters=params, compiled_query=compiled, search_mode=mode,
        query_hash=fingerprint, query_input_kind="research_question" if protocol.semantic_scholar_plain_text else "explicit_query",
        date_semantics="publication_date; unknown exact dates excluded",
        scope="provider title and abstract; English stemming" if bulk else "provider plain-text relevance matching",
        ranking="provider paperId ascending; not relevance" if bulk else "provider relevance",
        total_semantics="provider estimate; not a certified document count",
        selection_limit=protocol.max_results_per_query,
    )
    return _fetch(settings, transport, protocol, url, params, details, cursor=cursor, offset=offset)


def paper_query(settings, transport, paper_id, protocol):
    """AI-Researcher PaperQuery, using the same auth, parsing and date checks as keyword search."""
    if not re.fullmatch(r"[a-fA-F0-9]{40}", paper_id):
        return SearchResult("invalid_query", details={"request_sent": False})
    url = "https://api.semanticscholar.org/recommendations/v1/papers/forpaper/" + paper_id
    params = {"limit": min(20, protocol.max_results_per_query), "fields": FIELDS + ",venue"}
    details = {"search_mode": "recommendations", "source": "semantic_scholar", "retrieved_at": now(),
               "endpoint": url, "date_semantics": "recommendations filtered by publication date"}
    return _fetch(settings, transport, protocol, url, params, details)


def _fetch(settings, transport, protocol, url, params, details, *, cursor=None, offset=0):
    mode = details["search_mode"]
    bulk = mode == "bulk_boolean"
    fingerprint = details.get("query_hash")
    headers = {"User-Agent": "ResearchOpportunityLedger/0.2"}
    if settings.semantic_scholar_api_key:
        headers["x-api-key"] = settings.semantic_scholar_api_key
    try:
        with chat_client(25, transport, True) as client:
            response = client.get(url, params=params, headers=headers)
        details["http_status"] = response.status_code
        if response.status_code != 200:
            return SearchResult(
                "rate_limited" if response.status_code in {429, 403} else "http_error",
                details={**details, "retry_after": response.headers.get("retry-after")},
            )
        payload = response.json()
        records = payload["recommendedPapers" if mode == "recommendations" else "data"]
        total = payload.get("total")
        if isinstance(total, str) and re.fullmatch(r"[0-9]{1,32}", total):
            total = int(total)
        if not isinstance(records, list) or (total is not None and (type(total) is not int or total < 0)):
            raise ValueError("invalid_search_batch")
        next_cursor = None
        if mode == "recommendations":
            has_more = False
        elif bulk:
            token = payload.get("token")
            if token is not None:
                next_cursor = SemanticScholarCursor(
                    mode=mode, query_hash=fingerprint, page=protocol.page + 1, token=token
                ).model_dump(mode="json")
                if cursor and token == cursor.token:
                    next_cursor = None
                    details["pagination_error"] = "repeated_cursor"
            has_more = token is not None
        else:
            response_offset = payload.get("offset", offset)
            if type(response_offset) is not int or response_offset != offset:
                raise ValueError("response_offset_mismatch")
            details["response_offset"] = response_offset
            following = payload.get("next")
            # `total` is approximate. Only the provider's actual `next` can
            # establish a continuation; absence is the documented end of results.
            has_more = following is not None
            if following is not None:
                if type(following) is not int or following <= offset:
                    raise ValueError("invalid_next_offset")
                if following >= 1000:
                    details["pagination_error"] = "relevance_result_limit"
                else:
                    next_cursor = SemanticScholarCursor(
                        mode=mode, query_hash=fingerprint, page=protocol.page + 1, offset=following
                    ).model_dump(mode="json")
        documents, missing, undated, outside = [], 0, 0, 0
        processing_limit = 1000 if bulk else protocol.max_results_per_query
        for item in records[:processing_limit]:
            if not item.get("abstract"):
                missing += 1
                continue
            published = item.get("publicationDate")
            if not published:
                undated += 1
                continue
            if not protocol.date_from <= date.fromisoformat(published) <= protocol.date_to:
                outside += 1
                continue
            external = item.get("externalIds") or {}
            documents.append(DocumentInput(
                title=item["title"], url=item.get("url") or "https://www.semanticscholar.org/paper/" + item["paperId"],
                external_id="s2:" + item["paperId"], version="abstract:" + digest(item["abstract"])[:16],
                doi=external.get("DOI"), arxiv_id=external.get("ArXiv"), published_on=published,
                authors=[a.get("name", "") for a in item.get("authors", [])][:200],
                kind="technical_report" if "Report" in (item.get("publicationTypes") or []) else "paper",
                text=item["abstract"], text_kind="abstract", full_text_url=(item.get("openAccessPdf") or {}).get("url") or None,
                license_note="Semantic Scholar metadata; publisher full-text rights apply",
                provenance={"source": "semantic_scholar", "retrieved_at": details["retrieved_at"],
                            **({"venue": item["venue"]} if item.get("venue") else {})},
            ))
        selected = documents[:protocol.max_results_per_query]
        details.update(
            total_available=total, returned=len(records), eligible_documents=len(selected),
            eligible_in_batch=len(documents), processed_records=min(len(records), processing_limit),
            missing_abstract_count=missing, unknown_date_count=undated, outside_date_count=outside,
            not_saved_count=max(0, len(documents) - len(selected)),
            next_cursor=next_cursor,
            pagination_unknown=mode != "recommendations" and (total is None or (has_more and next_cursor is None)),
            source_incomplete=len(records) > processing_limit or len(documents) > len(selected) or outside > 0,
            truncated=has_more or len(records) > processing_limit or len(documents) > len(selected),
        )
        return SearchResult("succeeded", selected, details)
    except httpx.TimeoutException:
        return SearchResult("timeout", details=details)
    except httpx.HTTPError:
        return SearchResult("network_error", details=details)
    except (ValueError, KeyError, TypeError, AttributeError):
        return SearchResult("invalid_response", details=details)
