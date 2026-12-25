"""Additional public sources. One request per invocation; the runner owns budgets."""

import re
import time
from datetime import date
from xml.etree import ElementTree

import httpx

from . import researchstudio_sources as studio
from .db import digest, now
from .model import chat_client
from .providers import SearchResult
from .schemas import DocumentInput

_last_arxiv = 0.0


def search_additional(settings, transport, source, query, protocol):
    global _last_arxiv
    limit, page = protocol.max_results_per_query, protocol.page
    headers = {"User-Agent": "ResearchOpportunityLedger/0.2"}
    details = {
        "source": source,
        "query": query,
        "page": page,
        "limit": limit,
        "date_from": str(protocol.date_from),
        "date_to": str(protocol.date_to),
        "adapter_version": "0.3",
        "retrieved_at": now(),
        "truncated": False,
    }
    if source == "semantic_scholar":
        from .semantic_sources import search_semantic

        return search_semantic(settings, transport, query, protocol, details)
    elif source in studio.SOURCES:
        url, params = studio.request_page(source, query, protocol, details)
    elif source == "arxiv":
        from .arxiv_query import QUERY_VERSION, QueryError, compile_query

        url = "https://export.arxiv.org/api/query"
        details.update(adapter_version="0.4", query_interpretation_version=QUERY_VERSION)
        try:
            terms = compile_query(query)
        except QueryError as error:
            return SearchResult(
                "invalid_query", details={**details, "query_error": str(error), "request_sent": False}
            )
        details["compiled_query"] = terms
        params = {
            "search_query": f"({terms}) AND submittedDate:[{protocol.date_from:%Y%m%d}0000 TO {protocol.date_to:%Y%m%d}2359]",
            "start": (page - 1) * limit,
            "max_results": limit,
            "sortBy": "relevance",
        }
        details["date_semantics"] = "first_submission_date"
        # arXiv asks clients to space requests by at least three seconds.
        if transport is None:
            time.sleep(max(0, 3 - (time.monotonic() - _last_arxiv)))
            _last_arxiv = time.monotonic()
    elif source == "github_issues":
        url = "https://api.github.com/search/issues"
        params = {
            "q": f"{query} is:issue is:public created:{protocol.date_from}..{protocol.date_to}",
            "per_page": limit,
            "page": page,
        }
        if settings.github_token:
            headers["Authorization"] = "Bearer " + settings.github_token
        details.update(scientific_evidence=False, date_semantics="issue_created_at")
    elif source == "web":
        if not settings.brave_api_key:
            return SearchResult(
                "not_configured", details={**details, "required_setting": "LEDGER_BRAVE_API_KEY"}
            )
        url = "https://api.search.brave.com/res/v1/web/search"
        headers["X-Subscription-Token"] = settings.brave_api_key
        params = {
            "q": query,
            "count": limit,
            "offset": page - 1,
            "freshness": f"{protocol.date_from}to{protocol.date_to}",
        }
        details.update(
            scientific_evidence=False, date_semantics="search_engine_freshness; publication date unverified"
        )
    else:
        raise ValueError("unsupported provider")
    details.update(endpoint=url, parameters=params)
    try:
        with chat_client(25, transport, True) as client:
            response = client.get(url, params=params, headers=headers)
        details["http_status"] = response.status_code
        if source == "dblp" and response.status_code == 202 and "text/html" in response.headers.get("content-type", ""):
            return SearchResult("access_challenge", details=details)
        if response.status_code != 200:
            return SearchResult(
                "rate_limited" if response.status_code in {429, 403} else "http_error",
                details={**details, "retry_after": response.headers.get("retry-after")},
            )
        if source == "arxiv":
            if b"<!DOCTYPE" in response.content or b"<!ENTITY" in response.content:
                raise ValueError("xml_entities_disallowed")
            root = ElementTree.fromstring(response.content)
            ns = {
                "a": "http://www.w3.org/2005/Atom",
                "o": "http://a9.com/-/spec/opensearch/1.1/",
                "arxiv": "http://arxiv.org/schemas/atom",
            }
            if any(
                (entry.findtext("a:id", default="", namespaces=ns).split("?")[0].rstrip("/")
                 in {"http://arxiv.org/api/errors", "https://arxiv.org/api/errors"})
                for entry in root.findall("a:entry", ns)
            ):
                return SearchResult("query_rejected", details={**details, "reason": "provider_error_feed"})
            reported_total = root.findtext("o:totalResults", namespaces=ns)
            total = int(reported_total) if reported_total is not None else None
            if total is not None and total < 0:
                raise ValueError("invalid_total")
            docs, missing, undated, outside = [], 0, 0, 0
            records = root.findall("a:entry", ns)
            for entry in records[:limit]:
                aid = entry.findtext("a:id", namespaces=ns).split("/abs/")[-1]
                text = entry.findtext("a:summary", default="", namespaces=ns).strip()
                if not text:
                    missing += 1
                    continue
                published = entry.findtext("a:published", default="", namespaces=ns)[:10]
                if not published:
                    undated += 1
                    continue
                if not protocol.date_from <= date.fromisoformat(published) <= protocol.date_to:
                    outside += 1
                    continue
                doi = entry.findtext("arxiv:doi", default="", namespaces=ns).strip() or None
                docs.append(
                    DocumentInput(
                        title=" ".join(entry.findtext("a:title", namespaces=ns).split()),
                        url="https://arxiv.org/abs/" + aid,
                        external_id="arxiv:" + re.sub(r"v\d+$", "", aid),
                        arxiv_id=aid,
                        doi=doi,
                        version=aid + (":doi:" + digest(doi)[:12] if doi else ""),
                        published_on=published,
                        authors=[
                            a.findtext("a:name", default="", namespaces=ns)
                            for a in entry.findall("a:author", ns)
                        ][:200],
                        text=text,
                        text_kind="abstract",
                        full_text_url="https://arxiv.org/pdf/" + aid,
                        license_note="arXiv metadata; full-text license must be inspected separately",
                        provenance={
                            "source": source,
                            "retrieved_at": details["retrieved_at"],
                            "metadata_sha256": digest(response.text),
                            "doi_field": "arxiv:doi" if doi else None,
                        },
                    )
                )
            details.update(
                total_available=total,
                returned=len(records),
                eligible_documents=len(docs),
                missing_abstract_count=missing,
                unknown_date_count=undated,
                outside_date_count=outside,
                pagination_unknown=total is None,
                source_incomplete=len(records) > limit
                or (total is not None and total > (page - 1) * limit + len(records) and len(records) < limit),
                truncated=total is None or total > page * limit or len(records) > limit,
            )
            return SearchResult("succeeded", docs, details)
        data = response.json()
        if source in studio.SOURCES:
            return studio.parse_page(source, data, protocol, details)
        records = data.get("web", {}).get("results", []) if source == "web" else data["items"]
        docs, missing, undated = [], 0, 0
        for item in records[:limit]:
            if source == "github_issues":
                docs.append(
                    DocumentInput(
                        title=item["title"],
                        url=item["html_url"],
                        external_id="github-issue:" + str(item["id"]),
                        version=item.get("updated_at", "unknown"),
                        published_on=item["created_at"][:10],
                        kind="discussion",
                        text=(item.get("body") or item["title"])[:200000],
                        text_kind="manual_excerpt",
                        license_note="Public issue discussion; a lead, not scientific evidence",
                        provenance={
                            "source": source,
                            "state": item.get("state"),
                            "comments": item.get("comments"),
                            "repository_url": item.get("repository_url"),
                            "retrieved_at": details["retrieved_at"],
                        },
                    )
                )
            else:
                docs.append(
                    DocumentInput(
                        title=item["title"],
                        url=item["url"],
                        external_id="web:" + digest(item["url"]),
                        version="snippet:" + digest(item.get("description", ""))[:16],
                        kind="web_page",
                        text=item.get("description") or item["title"],
                        text_kind="manual_excerpt",
                        license_note="Search snippet only; original page must be read before use",
                        provenance={
                            "source": source,
                            "retrieved_at": details["retrieved_at"],
                            "is_search_snippet": True,
                        },
                    )
                )
        total = data.get("total_count")
        more = data.get("query", {}).get("more_results_available") if source == "web" else None
        details.update(
            returned=len(records),
            eligible_documents=len(docs),
            missing_abstract_count=missing,
            unknown_date_count=undated,
            total_available=total,
            pagination_unknown=type(more) is not bool if source == "web" else total is None,
            source_incomplete=bool(data.get("incomplete_results")) or len(records) > limit,
            truncated=(more is not False)
            if source == "web"
            else total is None or total > page * limit or bool(data.get("incomplete_results")),
        )
        return SearchResult("succeeded", docs, details)
    except httpx.TimeoutException:
        return SearchResult("timeout", details=details)
    except httpx.HTTPError:
        return SearchResult("network_error", details=details)
    except (ValueError, KeyError, TypeError, AttributeError, ElementTree.ParseError):
        return SearchResult("invalid_response", details=details)
