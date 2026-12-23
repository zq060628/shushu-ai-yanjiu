"""Paper search shared by imports and the read-only conversation."""

from .arxiv_query import compile_query
from .db import digest
from .document_coverage import reading_scope
from .local_query import QueryError, query_error_details, search_local
from .paper_sources import openalex_doi_filter
from .research_index import identifiers
from .schemas import Protocol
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
