"""ResearchStudio paper_search connectors, adapted for the ledger's one-page HTTP runner.
See RESEARCH_PLANNING_LICENSES.txt. No secondary lookups, SDK logins or hidden pagination.
"""

import re
from calendar import monthrange
from datetime import date, datetime, timezone
from html import unescape

from .providers import SearchResult
from .schemas import DocumentInput
from .source_identity import explicit_identifier

SOURCES = ("crossref", "dblp", "openreview")


def request_page(source, query, protocol, details):
    limit = protocol.max_results_per_query
    offset = (protocol.page - 1) * limit
    if source == "crossref":
        params = {
            "offset": offset, "rows": limit,
            "filter": f"from-pub-date:{protocol.date_from},until-pub-date:{protocol.date_to}",
            "sort": "relevance", "order": "desc",
        }
        identity = explicit_identifier(query)
        if identity and identity[0] == "doi":
            params["filter"] += ",doi:" + identity[1]
        elif query.startswith("title:"):
            params["query.title"] = query.removeprefix("title:").strip()
        else:
            params["query"] = query
        details["date_semantics"] = "Crossref published, print, online or issued"
        return "https://api.crossref.org/works", params
    if source == "dblp":
        details["date_semantics"] = "DBLP publication year"
        return "https://dblp.org/search/publ/api", {"q": query, "format": "json", "h": limit, "f": offset}
    # openreview-py search_notes, API v2 accepts forum rather than the documented papers.
    details["date_semantics"] = "OpenReview publication or submission time (UTC)"
    return "https://api2.openreview.net/notes/search", {
        "term": query, "content": "all", "group": "all", "source": "forum", "limit": limit, "offset": offset,
    }


def _crossref(item):
    authors = []
    for author in item.get("author", []):
        name_parts = []
        if author.get("given"):
            name_parts.append(author["given"])
        if author.get("family"):
            name_parts.append(author["family"])
        authors.append(" ".join(name_parts))
    for field in ("published", "published-print", "published-online", "issued"):
        parts = item.get(field, {}).get("date-parts", [[]])[0]
        if parts and parts[0]:
            break
    doi = item["DOI"]
    pdf = next((link["URL"] for link in item.get("link", []) if link.get("content-type") == "application/pdf"
                and link.get("URL", "").startswith("https://")), None)
    abstract = unescape(re.sub(r"<[^>]*>", " ", item.get("abstract", ""))).strip()
    references = {ref[1] for record in item.get("reference") or [] if isinstance(record, dict)
                  and (ref := explicit_identifier(record.get("DOI"))) and ref[0] == "doi"}
    title = (item.get("title") or [""])[0].strip()
    subtitle = (item.get("subtitle") or [""])[0].strip()
    if title and subtitle and not title.casefold().endswith(subtitle.casefold()):
        title = title.rstrip(":") + ": " + subtitle
    return dict(title=title, authors=authors, abstract=abstract,
                url="https://doi.org/" + doi, external_id="crossref:" + doi.lower(), doi=doi, full_text_url=pdf,
                venue=" ".join(item.get("container-title", [])), publication_type=item.get("type"),
                parts=parts, date_field=field, citation_count=item.get("is-referenced-by-count"),
                reference_dois=sorted(references),
                is_review_of=[rel["id"] for rel in (item.get("relation") or {}).get("is-review-of", [])
                              if rel.get("id-type") == "doi" and rel.get("id")])


def _dblp(hit):
    info = hit["info"]
    authors_info = info.get("authors", {}).get("author", [])
    if isinstance(authors_info, dict):
        authors_info = [authors_info]
    authors = [a.get("text", "") if isinstance(a, dict) else a for a in authors_info]
    key = info["key"]
    return dict(title=info.get("title", ""), authors=authors, abstract="", url="https://dblp.org/rec/" + key,
                external_id="dblp:" + key, doi=info.get("doi"), venue=info.get("venue"),
                publication_type=info.get("type"), parts=[int(info.get("year") or 0)], date_field="year")


def _or_field(content: dict, key: str, default=""):
    """Extract field from OpenReview content (handles v1 flat and v2 wrapped formats)."""
    v = content.get(key, default)
    if isinstance(v, dict) and "value" in v:
        return v["value"]
    return v


def _openreview(note):
    content = note["content"]
    note_id = note["id"]
    if note.get("replyto") or note.get("forum", note_id) != note_id or note.get("ddate"):
        return None
    title = (_or_field(content, "title", "") or "").strip()
    abstract = (_or_field(content, "abstract", "") or "").strip()
    authors = _or_field(content, "authors", []) or []
    if isinstance(authors, str):
        authors = [authors]
    field = "pdate" if note.get("pdate") else "cdate"
    pub = datetime.fromtimestamp(int(note[field]) / 1000, timezone.utc) if note.get(field) else None
    pdf = _or_field(content, "pdf")
    return dict(title=title, abstract=abstract, authors=authors, external_id="openreview:" + note_id,
                url="https://openreview.net/forum?id=" + note_id, doi=_or_field(content, "doi", None),
                full_text_url="https://openreview.net/pdf?id=" + note_id if pdf else None,
                venue=_or_field(content, "venue"), publication_type="conference-paper" if field == "pdate" else "preprint",
                parts=[pub.year, pub.month, pub.day] if pub else [], date_field=field)


def parse_page(source, data, protocol, details):
    if source == "crossref":
        message = data["message"]
        records, total, parse = message["items"], message.get("total-results"), _crossref
    elif source == "dblp":
        hits = data["result"]["hits"]
        records, total, parse = hits.get("hit", []), int(hits["@total"]), _dblp
    else:
        records, total, parse = data["notes"], data.get("count"), _openreview
    if not isinstance(records, list):
        raise ValueError("invalid records")
    limit, page = protocol.max_results_per_query, protocol.page
    docs = []
    missing = unknown = outside = partial = invalid = 0
    for record in records[:limit]:
        try:
            paper = parse(record)
            if paper is None:
                continue
            if paper.get("is_review_of") or paper.get("publication_type") == "peer-review":
                details["excluded_reviews"] = details.get("excluded_reviews", 0) + 1
                continue
            title = paper.pop("title").strip()
            if not title:
                invalid += 1
                continue
            parts = paper.pop("parts")
            if not parts or not parts[0]:
                unknown += 1
                continue
            # Compare the whole interval. A DBLP year cannot certify a specific day.
            year = parts[0]
            month = parts[1] if len(parts) > 1 else None
            day = parts[2] if len(parts) > 2 else None
            first = date(year, month or 1, day or 1)
            last = date(year, month or 12, day or monthrange(year, month or 12)[1])
            if last < protocol.date_from or first > protocol.date_to:
                outside += 1
                continue
            if first < protocol.date_from or last > protocol.date_to:
                unknown += 1
                continue
            abstract = paper.pop("abstract")
            doc = DocumentInput(
                title=title, url=paper.pop("url"), external_id=paper.pop("external_id"),
                authors=paper.pop("authors"), doi=paper.pop("doi"), full_text_url=paper.pop("full_text_url", None),
                published_on=first if day else None, version="abstract" if abstract else "metadata",
                text=abstract or title, text_kind="abstract" if abstract else "manual_excerpt",
                license_note="Public bibliographic record. The provider's terms apply.",
                provenance=dict(source=source, year=year, date_parts=parts, metadata_only=not abstract,
                                date_precision="day" if day else "month" if month else "year", **paper),
            )
        except (ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError):
            invalid += 1
            continue
        docs.append(doc)
        missing += not abstract
        partial += not day
    details.update(returned=len(records), total_available=total, eligible_documents=len(docs),
                   missing_abstract_count=missing, unknown_date_count=unknown, partial_date_count=partial,
                   outside_date_count=outside, invalid_record_count=invalid,
                   pagination_unknown=total is None and len(records) >= limit,
                   truncated=total > page * limit if total is not None else len(records) >= limit,
                   source_incomplete=bool(invalid or len(records) > limit or
                                          (total is not None and len(records) < limit
                                           and total > (page - 1) * limit + len(records))))
    status = "invalid_response" if invalid and invalid == len(records) else "succeeded"
    return SearchResult(status, docs, details)
