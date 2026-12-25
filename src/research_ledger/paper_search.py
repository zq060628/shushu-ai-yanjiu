"""Paper search shared by imports and the read-only conversation."""

from pydantic import ValidationError

from .arxiv_query import compile_query
from .db import digest
from .document_coverage import reading_scope
from .local_query import QueryError, query_error_details, search_local
from .paper_sources import openalex_doi_filter
from .research_index import identifiers
from .schemas import Protocol, SemanticScholarCursor
from .scope_screening import date_bounds


def protocol_for(request, query, stage):
    start, end = date_bounds(request, stage)
    return Protocol(
        mode="offline" if request.sources == ["local"] else "online",
        sources=request.sources,
        queries=[query],
        date_from=start,
        date_to=end,
        max_results_per_query=request.max_results,
    )


def search_key(source, protocol, *, rows=None, keywords=False, pages=1):
    """One physical request. Stage and rationale are audit metadata, not query inputs."""
    query = protocol.queries[0]
    if source == "arxiv":
        try:
            query = compile_query(query)
        except QueryError:
            pass  # The adapter records the actual syntax error.
    elif source == "openalex":
        query = openalex_doi_filter(query) or query
    key = {
        "source": source,
        "query": query,
        "from": str(protocol.date_from),
        "to": str(protocol.date_to),
        "page": protocol.page,
        "limit": protocol.max_results_per_query,
    }
    if source == "semantic_scholar":
        key["cursor"] = protocol.model_dump(mode="json").get("semantic_scholar_cursor")
        key["plain"] = protocol.semantic_scholar_plain_text
    if source == "local":
        key.update(
            pages=pages,
            keywords=keywords,
            snapshot=sorted(
                (d.id, d.version, d.text_hash, d.parse_hash, digest(d.content))
                for d in rows
            ),
        )
    return digest(key)


def local_results(rows, protocol, *, keywords=False, pages=1, identifier=None):
    _, matches, undated_matches, status, details = local_candidates(rows, protocol, keywords=keywords, identifier=identifier)
    return local_page(rows, protocol, pages, matches, undated_matches, status, details)


def local_candidates(rows, protocol, *, keywords=False, identifier=None):
    query = protocol.queries[0]
    eligible = [
        d
        for d in rows
        if d.content.get("published_on")
        and str(protocol.date_from)
        <= d.content["published_on"]
        <= str(protocol.date_to)
    ]
    undated = [d for d in rows if not d.content.get("published_on")]
    status = "succeeded"
    try:
        if identifier:
            matches = [d for d in eligible if identifier in identifiers(d)]
            undated_matches = [d for d in undated if identifier in identifiers(d)]
            details = {"matching": "identifier", "compiled_query": identifier}
        else:
            matches, details = search_local(eligible, query, as_keywords=keywords)
            undated_matches, _ = search_local(undated, query, as_keywords=keywords)
    except QueryError as error:
        matches, undated_matches, status, details = (
            [],
            [],
            "invalid_query",
            query_error_details(error),
        )
    return eligible, matches, undated_matches, status, details


def local_page(rows, protocol, pages, matches, undated_matches, status, details):
    limit = protocol.max_results_per_query * pages
    found = matches[:limit]
    return (
        found,
        status,
        {
            **details,
            "snapshot_document_count": len(rows),
            "date_semantics": "published_on",
            "truncated": len(matches) > limit,
            "returned": len(found),
            "total_available": len(matches),
            "scope": "project library; undated records excluded",
            "unknown_date_count": len(undated_matches),
            "text_extraction_incomplete": any(
                reading_scope(d)["text_extraction_incomplete"] for d in found
            ),
        },
    )


def search_pages(source, protocol, max_pages, fetch, audit, *, keywords=False):
    """Discovery and conversation share continuation checks. Each caller owns its ledger."""
    source_cursor, previous_page = None, None
    seen_cursors = set()
    for page in range(1, max_pages + 1):
        current = protocol.model_copy(update={"page": page})
        if source == "semantic_scholar":
            current.semantic_scholar_cursor = source_cursor
            current.semantic_scholar_plain_text = keywords
        response, current_page = fetch(current)
        if response is None or response.status != "succeeded":
            break
        if previous_page is not None:
            audit(previous_page, pagination_followed_by_attempt_index=current_page)
        if not response.details.get("truncated") or response.details.get("returned") == 0:
            break
        if source == "yila" and response.details.get("next_offset") is None:
            break
        if source == "semantic_scholar":
            following = response.details.get("next_cursor")
            if following is None:
                break
            try:
                source_cursor = SemanticScholarCursor.model_validate(following)
            except ValidationError:
                audit(current_page, pagination_error="invalid_next_cursor")
                break
            cursor_key = digest(source_cursor.model_dump(exclude={"page"}))
            if (
                cursor_key in seen_cursors
                or source_cursor.page != page + 1
                or source_cursor.query_hash != response.details.get("query_hash")
                or source_cursor.mode != response.details.get("search_mode")
            ):
                audit(current_page, pagination_error="cursor_context_mismatch")
                break
            seen_cursors.add(cursor_key)
        previous_page = current_page
