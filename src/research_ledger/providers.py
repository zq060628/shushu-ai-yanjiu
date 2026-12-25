"""Bounded read-only adapters. No hidden retries, arbitrary URL fetching, or repository execution."""

from dataclasses import dataclass, field

import httpx

from .model import chat_client
from .paper_sources import openalex_doi_filter, openalex_pdfs
from .schemas import DocumentInput, Protocol


@dataclass
class SearchResult:
    status: str
    documents: list[DocumentInput] = field(default_factory=list)
    details: dict = field(default_factory=dict)


def acquisition_error(error, details):
    """Retain safe acquisition guards without exposing arbitrary exception messages."""
    safe = {
        "non_public_address",
        "public_https_url_required",
        "document_size_limit",
        "unpinned_destination",
        "unvalidated_destination",
    }
    reason = str(error)
    return SearchResult(reason if reason in safe else "invalid_response", details=details)


def reconstruct_abstract(index):
    if not isinstance(index, dict):
        return ""
    positions = {
        pos: word
        for word, offsets in index.items()
        for pos in offsets
        if isinstance(pos, int) and 0 <= pos < 12000
    }
    return " ".join(positions[p] for p in sorted(positions))[:60000]


class SearchProviders:
    def __init__(self, settings, transport=None):
        self.settings, self.transport = settings, transport

    def paper_query(self, paper_id, protocol):
        from .semantic_sources import paper_query

        return paper_query(self.settings, self.transport, paper_id, protocol)

    def search(self, source: str, query: str, protocol: Protocol, *, related_ids=()):
        if source in {"semantic_scholar", "arxiv", "github_issues", "web", "crossref", "dblp", "openreview"}:
            from .source_adapters import search_additional

            return search_additional(self.settings, self.transport, source, query, protocol)
        details = {
            "date_from": str(protocol.date_from),
            "date_to": str(protocol.date_to),
            "page": protocol.page,
            "limit": protocol.max_results_per_query,
            "attempt": 1,
            "adapter_version": "0.2",
            "truncated": False,
        }
        headers = {"User-Agent": "ResearchOpportunityLedger/0.1 (research prototype)"}
        if source == "openalex":
            url = "https://api.openalex.org/works"
            params = {
                "filter": f"from_publication_date:{protocol.date_from},"
                f"to_publication_date:{protocol.date_to}",
                "per-page": protocol.max_results_per_query,
                "page": protocol.page,
            }
            exact = openalex_doi_filter(query)
            if related_ids:
                exact = "ids.openalex:" + "|".join(related_ids)
            if exact:
                params["filter"] = exact + "," + params["filter"]
                details.update(matching="identifier", compiled_query=exact)
            else:
                params["search"] = query
            details["date_semantics"] = "publication_date"
            if self.settings.openalex_api_key:
                params["api_key"] = self.settings.openalex_api_key
        elif source == "github":
            url = "https://api.github.com/search/repositories"
            params = {
                "q": f"{query} created:{protocol.date_from}..{protocol.date_to}",
                "per_page": protocol.max_results_per_query,
                "page": protocol.page,
            }
            details["date_semantics"] = "repository_created_at"
            details["scientific_evidence"] = False
            if self.settings.github_token:
                headers["Authorization"] = f"Bearer {self.settings.github_token}"
        else:
            raise ValueError("unsupported provider")
        details["endpoint"] = url
        details["parameters"] = {k: v for k, v in params.items() if k != "api_key"}
        try:
            with chat_client(20, self.transport, True) as client:
                response = client.get(url, params=params, headers=headers)
            details["http_status"] = response.status_code
            if response.status_code != 200:
                details["retry_after"] = response.headers.get("retry-after")
                return SearchResult(
                    "rate_limited" if response.status_code == 429 else "http_error", details=details
                )
            data = response.json()
            records = data["results"] if source == "openalex" else data["items"]
            total = data.get("meta", {}).get("count") if source == "openalex" else data.get("total_count")
            details.update(
                total_available=total,
                returned=len(records),
                pagination_unknown=total is None,
                source_incomplete=bool(data.get("incomplete_results"))
                or len(records) > protocol.max_results_per_query,
                truncated=total is None
                or total > protocol.page * protocol.max_results_per_query
                or bool(data.get("incomplete_results")),
            )
            documents = []
            skipped = 0
            for item in records[: protocol.max_results_per_query]:
                if source == "openalex":
                    text = reconstruct_abstract(item.get("abstract_inverted_index"))
                    if not text:
                        skipped += 1
                        continue
                    documents.append(
                        DocumentInput(
                            title=item["title"],
                            url=item.get("doi") or item["id"],
                            external_id=item["id"],
                            version=f"metadata:{item.get('updated_date', 'unknown')}:refs-v1",
                            published_on=item.get("publication_date"),
                            text=text,
                            text_kind="abstract",
                            license_note="OpenAlex metadata; original full-text reuse rights not established",
                            referenced_works=item.get("referenced_works"),
                            reference_source=item["id"] if "referenced_works" in item else None,
                            doi=item.get("doi"),
                            authors=[
                                a.get("author", {}).get("display_name", "")
                                for a in item.get("authorships", [])
                            ][:200],
                            full_text_url=(item.get("best_oa_location") or {}).get("pdf_url"),
                            provenance={
                                "source": "openalex",
                                "related_works": item.get("related_works") or [],
                                "venue": ((item.get("primary_location") or {}).get("source") or {}).get("display_name"),
                                "publication_type": item.get("type"),
                                "endpoint": url,
                                "retrieved_metadata_at": item.get("updated_date"),
                                **({"is_retracted": item["is_retracted"]} if "is_retracted" in item else {}),
                                "open_access_urls": openalex_pdfs(item),
                            },
                        )
                    )
                else:
                    documents.append(
                        DocumentInput(
                            title=item["full_name"],
                            url=item["html_url"],
                            external_id=f"github:{item['id']}",
                            version=f"metadata:{item.get('pushed_at', 'unknown')}",
                            published_on=item.get("created_at", "")[:10] or None,
                            kind="repository",
                            text=item.get("description") or item["full_name"],
                            text_kind="manual_excerpt",
                            license_note=f"Repository metadata; license: {(item.get('license') or {}).get('spdx_id', 'unknown')}",
                            provenance={
                                "source": "github",
                                "repository": item["full_name"],
                                "stars": item.get("stargazers_count"),
                                "forks": item.get("forks_count"),
                                "pushed_at": item.get("pushed_at"),
                                "archived": item.get("archived"),
                                "language": item.get("language"),
                                "default_branch": item.get("default_branch"),
                            },
                        )
                    )
            details["missing_abstract_count"] = skipped
            details["eligible_documents"] = len(documents)
            return SearchResult("succeeded", documents, details)
        except httpx.TimeoutException:
            return SearchResult("timeout", details=details)
        except httpx.HTTPError:
            return SearchResult("network_error", details=details)
        except (ValueError, KeyError, TypeError, AttributeError):
            return SearchResult("invalid_response", details=details)
