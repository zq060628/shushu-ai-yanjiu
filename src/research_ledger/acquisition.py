"""Bounded public-document acquisition with immutable snapshots and text locations."""

import base64
import ipaddress
import json
import re
import socket
from dataclasses import dataclass
from itertools import chain
from urllib.parse import urljoin, urlsplit

import httpx
from httpcore._backends.sync import SyncBackend
from pypdf.errors import PyPdfError

from .citation_sources import semantic_citations
from .db import digest, now
from .html_text import PageText
from .model import chat_client
from .paper_sources import alternate_links, known_links, openalex_pdfs, paper_ids
from .research_index import title_key
from .pdf_extract import MAX_PDF_BYTES, extract_pdf
from .providers import SearchResult, acquisition_error, reconstruct_abstract
from .repository_files import repository_file_kind
from .schemas import DocumentInput
from .snapshot_store import store_snapshot
from .source_identity import identifier_audit

MAX_BYTES = MAX_PDF_BYTES
MAX_TEXT = 200000
MAX_STORED_TEXT = 500000
# Some local TUN proxies synthesize RFC 2544 addresses for public DNS names.
# Only these fixed public HTTPS origins may use that range; TLS verification
# remains enabled. Arbitrary discovered hosts and all private/LAN ranges stay blocked.
PROXY_ORIGINS = {
    "arxiv.org",
    "export.arxiv.org",
    "api.github.com",
    "api.openalex.org",
    "aclanthology.org",
    "api.semanticscholar.org",
}
PROXY_DNS_RANGE = ipaddress.ip_network("198.18.0.0/15")
# Some local proxy resolvers also return RFC 5180 benchmarking AAAA records.
# Discard these only for the fixed origins above; never connect to them.
# A separately validated usable address is still mandatory.
IGNORED_PROXY_IPV6_RANGE = ipaddress.ip_network("2001:2::/48")


@dataclass(frozen=True)
class ResolvedDestination:
    """A destination whose addresses were validated and must be pinned for connection."""

    host: str
    addresses: tuple[str, ...]
    ignored_benchmark_addresses: tuple[str, ...] = ()


def resolve_public(url, *, allow_proxy_aliases=True):
    """Validate a destination and freeze the resolved addresses for the actual connection.

    ``public_url`` deliberately cannot be the only guard: a name that resolves to a
    public address during validation can resolve to a private one moments later at
    connect time (DNS rebinding / TOCTOU). Callers must therefore connect to the
    frozen ``addresses``, never re-resolve the hostname. TLS SNI and the ``Host``
    header still carry the original name, so certificate verification is unchanged.
    """
    parsed = urlsplit(str(url))
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("public_https_url_required")
    if parsed.port not in {None, 443}:
        raise ValueError("public_https_url_required")
    host = parsed.hostname
    pinned, ignored = [], []
    for addr in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM):
        ip = ipaddress.ip_address(addr[4][0])
        provider_alias = allow_proxy_aliases and host in PROXY_ORIGINS
        if provider_alias and ip.version == 6 and ip in IGNORED_PROXY_IPV6_RANGE:
            ignored.append(ip.compressed)
            continue
        trusted_proxy = provider_alias and ip in PROXY_DNS_RANGE
        routing_address = (ip.ipv4_mapped or ip) if ip.version == 6 else ip
        if not (routing_address.is_global and not routing_address.is_multicast) and not trusted_proxy:
            raise ValueError("non_public_address")
        if ip.compressed not in pinned:
            pinned.append(ip.compressed)
    if not pinned:
        raise ValueError("non_public_address")
    return ResolvedDestination(host.encode("idna").decode("ascii"), tuple(pinned), tuple(ignored))


def public_url(url):
    """Backwards-compatible validation-only entry point; see ``resolve_public``."""
    resolve_public(url)


class _PinnedBackend(SyncBackend):
    """Reject any address that was not validated, then connect to a frozen address.

    httpcore receives the original hostname as ``host``; because the validated
    addresses are already numeric, ``connect_tcp`` never performs a second DNS
    lookup. httpcore normally passes the request hostname; only the exact hostname
    validated for this transport may be translated to its already pinned address.
    """

    def __init__(self, addresses, backend=None, *, validated_host=None):
        self._addresses = tuple(addresses)
        self._backend = backend or SyncBackend()
        self._validated_host = validated_host
        self.connected = []

    def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        address = self._addresses[0]
        if port != 443:
            raise ValueError("unvalidated_destination")
        if host != self._validated_host:
            try:
                requested = ipaddress.ip_address(host)
            except ValueError as e:
                raise ValueError("unpinned_destination") from e
            if requested.compressed not in self._addresses:
                raise ValueError("unvalidated_destination")
        self.connected.append(address)
        return self._backend.connect_tcp(
            address, port, timeout=timeout, local_address=local_address, socket_options=socket_options
        )


def fetch_transport(addresses, *, validated_host=None):
    """Build an HTTPS transport whose sockets may only use pre-validated addresses.

    Only the httpcore connection pool is supplied, so every TLS decision (SNI,
    ``Host`` header, certificate verification) stays entirely with httpx.
    """
    import httpcore

    backend = _PinnedBackend(addresses, validated_host=validated_host)
    pool = httpcore.ConnectionPool(
        ssl_context=httpx.create_ssl_context(),
        max_connections=10,
        max_keepalive_connections=5,
        network_backend=backend,
    )
    transport = httpx.HTTPTransport()
    transport._pool = pool
    return transport, backend


def parse_content(raw, content_type, url, text_limit=None):
    text_limit = MAX_TEXT if text_limit is None else text_limit
    if type(text_limit) is not int or not 1 <= text_limit <= MAX_STORED_TEXT:
        raise ValueError("invalid_text_limit")
    location_limit = 5000 if text_limit > MAX_TEXT else 2000
    segments, parts = [], []
    navigation = {"status": "unavailable", "method": "not_checked", "entries": []}
    coverage = {"semantic_completeness_verified": False, "ocr_performed": False}
    truncated = False
    if raw.startswith(b"%PDF-") or "application/pdf" in content_type:
        parsed = extract_pdf(raw, text_limit)
        parts = [parsed["text"]]
        segments = parsed["segments"]
        truncated = parsed["truncated"]
        navigation = parsed["navigation"]
        coverage.update(parsed["coverage"])
        parser = "pypdfium2/5+coverage-v1" if parsed["parser"] == "pdfium" else "pypdf/7+coverage-v1+bookmarks-v1"
    else:
        if not any(t in content_type for t in ["text/", "html", "xml", "json"]):
            raise ValueError("unsupported_content_type")
        text = raw.decode("utf-8", errors="replace")
        is_html = "html" in content_type or "<html" in text[:1000].lower()
        if is_html:
            page = PageText()
            page.feed(text)
            page.close()
            text, navigation = page.normalized(text_limit)
        offset = 0
        for i, line in enumerate(text.splitlines(keepends=True)):
            segments.append({"start": offset, "end": offset + len(line), "paragraph": i + 1})
            offset += len(line)
        parts = [text]
        parser = "html-text/2+headings-v1" if is_html else "utf8/1"
        coverage.update(format="html" if is_html else "text")
    text = "".join(parts)
    if not text.strip():
        raise ValueError("no_extractable_text_ocr_required")
    truncated = truncated or len(text) > text_limit
    text = text[:text_limit]
    segments = [{**s, "end": min(s["end"], len(text))} for s in segments if s["start"] <= len(text)]
    locations_truncated = len(segments) > location_limit
    segments = segments[:location_limit]
    incomplete = truncated or bool(coverage.get("pages_requiring_review"))
    coverage.update(
        status="gaps_detected" if incomplete else "unverified",
        saved_characters=len(text),
        locations_truncated=locations_truncated,
    )
    return (
        text,
        segments,
        {
            "parser": parser,
            "text_truncated": truncated,
            "text_limit": text_limit,
            "location_limit": location_limit,
            "origin_url": str(url),
            "text_extraction_incomplete": incomplete,
            "text_coverage": coverage,
            "section_navigation": navigation,
        },
    )


def parsed_document(source, raw, ctype, url, audit, text_limit=None):
    text, segments, metadata = parse_content(raw, ctype, url, text_limit=text_limit)
    data = {k: v for k, v in source.items() if k in DocumentInput.model_fields}
    data.update(
        text=text,
        text_kind="full_text",
        version="body:"
        + audit["raw_sha256"][:32]
        + (":parse-v6" if metadata["parser"].startswith("pypdfium2/") else
           ":parse-v5" if metadata["parser"].startswith("pypdf/7") else
           ":parse-v4" if metadata["parser"].startswith("html") else ":parse-v3")
        + (f":read-{metadata['text_limit']}" if metadata["text_limit"] != 200000 else ""),
        segments=segments,
        provenance={**source.get("provenance", {}), **audit, **metadata},
    )
    if data["provenance"].get("metadata_only"):
        data["provenance"]["metadata_only"] = False
    if source["kind"] in {"repository", "web_page"}:
        data["kind"] = "project_document" if source["kind"] == "repository" else "web_page"
    return DocumentInput.model_validate(data), metadata


class Acquisition:
    def __init__(self, settings, transport=None):
        self.settings, self.transport = settings, transport

    def fetch(self, url, headers=None, *, snapshot=True):
        # Resolve once, validate, and pin the validated address for the connection.
        # Redirects are recorded, never silently followed.
        destination = None if self.transport is not None else resolve_public(url)
        transport = self.transport
        pinned_backend = None
        if transport is None:
            transport, pinned_backend = fetch_transport(destination.addresses, validated_host=destination.host)
        with chat_client(30, transport, True) as client:
            with client.stream(
                "GET", str(url), headers=headers or {"User-Agent": "ResearchOpportunityLedger/0.2"}
            ) as response:
                status, ctype = response.status_code, response.headers.get("content-type", "")
                if status != 200:
                    return (
                        b"",
                        ctype,
                        {
                            "http_status": status,
                            "location": response.headers.get("location"),
                            "retry_after": response.headers.get("retry-after"),
                        },
                    )
                raw = bytearray()
                for block in response.iter_bytes():
                    raw.extend(block)
                    if len(raw) > MAX_BYTES:
                        raise ValueError("document_size_limit")
        if not snapshot:
            return bytes(raw), ctype, {"http_status": 200}
        sha = store_snapshot(self.settings.snapshot_dir, raw)
        audit = {"http_status": 200, "raw_sha256": sha, "retrieved_at": now(), "bytes": len(raw)}
        if destination is not None:
            # Record which validated address the socket actually used, so a
            # snapshot can be audited for the rebinding guard rather than trusted.
            audit["pinned_addresses"] = list(destination.addresses)
            audit["connection_attempt_addresses"] = list(pinned_backend.connected)
            if destination.ignored_benchmark_addresses:
                audit["ignored_benchmark_addresses"] = list(destination.ignored_benchmark_addresses)
        return bytes(raw), ctype, audit

    def full_text(self, document):
        source = document.content if hasattr(document, "content") else document
        if source.get("kind") in {"paper", "technical_report"}:
            result, _ = self.paper(document)
            return result
        return self._read_source(source, source.get("full_text_url") or source.get("url"))[0]

    def paper(self, document, *, preview=False, lookup_alternates=True):
        """Resolve one work, using the same validated PDF path for preview and research."""
        source = dict(getattr(document, "content", document))
        source["external_id"] = getattr(document, "external_id", source.get("external_id", ""))
        check = identifier_audit(source, source["external_id"])
        if check["status"] == "conflict":
            return SearchResult("source_identity_conflict", details={"identity_check": check, "request_sent": False}), None
        attempts, visited = [], set()
        result = SearchResult("no_public_copy", details={"request_sent": False})
        _, aid = paper_ids(source)
        urls = chain(known_links(source), alternate_links(self, source, attempts) if lookup_alternates else ())
        canonical = None
        if not preview and aid:
            if lookup_alternates and re.search(r"v\d+$", aid):
                canonical = "https://arxiv.org/pdf/" + re.sub(r"v\d+$", "", aid)
                urls = chain(urls, [canonical])
            urls = chain(urls, ["https://arxiv.org/html/" + aid])
        if not preview and source.get("url") and not aid:
            urls = chain(urls, [source["url"]])
        for url in urls:
            # Resolve and pin every new destination separately. Never forward provider credentials.
            edition = source.get("archive_editions", {}).get(url)
            verify_revision = url == canonical
            for _ in range(6):
                if not url or url in visited:
                    break
                visited.add(url)
                parsed = urlsplit(url)
                if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
                    attempts.append({"status": "public_https_url_required"})
                    break
                target = {**source, "full_text_url": url}
                if edition:
                    target["provenance"] = {**source.get("provenance", {}), "openaire_edition": edition}
                if identifier_audit(target, source["external_id"])["status"] == "conflict":
                    attempts.append({"status": "source_identity_conflict"})
                    break
                result, raw = self._read_source(target, url, preview=preview)
                # The canonical PDF can change. Only its own version stamp binds it to this revision.
                if verify_revision and result.documents and not re.search(
                    rf"(?im)^arxiv:[ \t]*{re.escape(aid)}[ \t]+\[", result.documents[0].text[:6000]
                ):
                    result = SearchResult("source_identity_conflict")
                if (edition and result.documents and
                        title_key(source["title"]) not in title_key(result.documents[0].text[:4000])):
                    result = SearchResult("source_identity_conflict")
                details = result.details
                attempts.append({"host": parsed.hostname, "status": result.status,
                                 "http_status": details.get("http_status")})
                if result.status == "succeeded":
                    details["source_attempts"] = attempts
                    return result, raw
                location = details.pop("location", None)
                if details.get("http_status") not in {301, 302, 303, 307, 308} or not location:
                    break
                url = urljoin(url, location)
        result.details["source_attempts"] = attempts
        return result, None

    def _read_source(self, source, url, *, preview=False):
        details = {"source": "full_text", "url": str(url)}
        try:
            raw, ctype, audit = self.fetch(url, snapshot=False)
            details.update(audit)
            if audit["http_status"] != 200:
                code = "rate_limited" if audit["http_status"] == 429 else "http_error"
                return SearchResult(code, details=details), None
            pdf = raw.startswith(b"%PDF-")
            if preview:
                if not pdf:
                    return SearchResult("not_pdf", details=details), None
                return SearchResult("succeeded", details=details), raw
            if not pdf and source.get("kind") in {"paper", "technical_report"}:
                # A DOI landing page, login screen or abstract must never become full-text evidence.
                if "html" not in ctype.lower() or not re.search(rb"<article\b", raw, re.I) or not re.search(
                    r"<h[2-6]\b[^>]*>.{0,140}?(?:method|result|experiment|discussion|conclusion|方法|结果|结论)",
                    raw.decode("utf-8", errors="replace"), re.I
                ):
                    return SearchResult("not_full_text", details=details), None
            audit.update(raw_sha256=store_snapshot(self.settings.snapshot_dir, raw), retrieved_at=now(), bytes=len(raw))
            details.update(audit)
            doc, metadata = parsed_document(source, raw, ctype, url, audit, MAX_STORED_TEXT if pdf else None)
            details.update(metadata)
            return SearchResult("succeeded", [doc], details), None
        except ImportError:
            return SearchResult("parser_not_installed", details=details), None
        except (ValueError, OSError, PyPdfError) as e:
            safe = {
                "public_https_url_required", "non_public_address", "encrypted_pdf", "page_limit_exceeded",
                "pdf_limits_unavailable", "pdf_parse_failed", "pdf_parse_timeout", "pdf_parser_busy",
                "pdf_result_size_limit", "snapshot_hash_mismatch", "unexpected_snapshot_entry",
                "unsupported_content_type", "no_extractable_text_ocr_required", "document_size_limit",
            }
            return SearchResult(str(e) if str(e) in safe else "parse_failed", details=details), None
        except httpx.HTTPError:
            return SearchResult("network_error", details=details), None

    def repository(self, document, part):
        source = document.content
        match = re.fullmatch(r"https://github.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/?", source["url"])
        if not match or part not in {"readme", "releases", "issues", "contents"}:
            return SearchResult("invalid_repository", details={"part": part})
        repo = match[1]
        url = f"https://api.github.com/repos/{repo}/{part}" + (
            "?per_page=5" if part in {"releases", "issues"} else ""
        )
        return self.github_payload(source, url, part)

    def github_payload(self, source, url, part):
        headers = {"Accept": "application/vnd.github+json", "User-Agent": "ResearchOpportunityLedger/0.2"}
        if self.settings.github_token:
            headers["Authorization"] = "Bearer " + self.settings.github_token
        details = {"source": "github_detail", "part": part, "url": url, "scientific_evidence": False}
        try:
            raw, _, audit = self.fetch(url, headers)
            details.update(audit)
            if audit["http_status"] != 200:
                return SearchResult(
                    "rate_limited" if audit["http_status"] in {403, 429} else "http_error", details=details
                )
            payload, docs = json.loads(raw), []
            if part == "contents":
                # This is a manifest; individual files are separate bounded requests.
                details["files"] = [
                    {
                        "name": f["name"],
                        "path": f["path"],
                        "url": f["url"],
                        "sha": f["sha"],
                        "size": f.get("size", 0),
                    }
                    for f in payload
                    if f["type"] == "file"
                ][:100]
            else:
                for item in payload if isinstance(payload, list) else [payload]:
                    if part in {"readme", "code_file"}:
                        if item.get("encoding") != "base64" or item.get("size", 0) > 200000:
                            continue
                        text = base64.b64decode(item["content"]).decode("utf-8", errors="replace")
                    else:
                        text = item.get("body") or item.get("name") or item.get("title") or "No description"
                    docs.append(
                        DocumentInput(
                            title=source["title"] + " · " + (item.get("name") or item.get("title") or part),
                            url=item.get("html_url") or source["url"],
                            external_id=f"{source['external_id']}:{part}:"
                            + str(item.get("id") or item.get("path", "README")),
                            parent_external_id=source["external_id"],
                            version=str(item.get("sha") or item.get("updated_at") or digest(text))[:90]
                            + ":kind-v2",
                            kind="discussion"
                            if part == "issues"
                            else repository_file_kind(item.get("path") or item.get("name") or "")
                            if part == "code_file"
                            else "project_document",
                            text=text[:200000] or "No content",
                            text_kind="readme" if part == "readme" else "manual_excerpt",
                            published_on=(item.get("created_at") or item.get("published_at") or "")[:10]
                            or None,
                            license_note=source["license_note"],
                            provenance={
                                **audit,
                                "source": "github",
                                "part": part,
                                "file_kind_version": 2,
                                "state": item.get("state"),
                                "prerelease": item.get("prerelease"),
                            },
                        )
                    )
            details["truncated"] = isinstance(payload, list) and len(payload) >= 5
            return SearchResult("succeeded", docs, details)
        except (ValueError, KeyError, TypeError, OSError) as error:
            return acquisition_error(error, details)
        except httpx.HTTPError:
            return SearchResult("network_error", details=details)

    def citations(self, external_id, direction, limit=8, *, page=1, offset=0):
        if not external_id.startswith("https://openalex.org/"):
            return semantic_citations(self, external_id, direction, limit, offset)
        if not re.fullmatch(r"https://openalex.org/W\d+", external_id) or direction not in {
            "references",
            "citations",
        }:
            return SearchResult("citation_identifier_missing", details={"direction": direction})
        if type(page) is not int or not 1 <= page <= 5:
            return SearchResult("citation_identifier_missing", details={"direction": direction})
        limit = min(max(limit, 1), 15)
        # OpenAlex: cites:W finds incoming citations; cited_by:W finds references.
        filter_name = "cites" if direction == "citations" else "cited_by"
        url = f"https://api.openalex.org/works?filter={filter_name}:{external_id.rsplit('/', 1)[1]}&per_page={limit}&page={page}"
        details = {
            "source": "citation_chain",
            "seed": external_id,
            "direction": direction,
            "url": url,
            "page": page,
            "limit": limit,
            "date_semantics": "unrestricted prior-art citation expansion",
        }
        try:
            # Optional key is sent only to its fixed API host, omitted from audit URLs.
            request_url = url
            if self.settings.openalex_api_key:
                request_url += "&api_key=" + self.settings.openalex_api_key
            raw, _, audit = self.fetch(request_url)
            details.update(audit)
            if audit["http_status"] != 200:
                details.pop("location", None)
                return SearchResult(
                    "rate_limited" if audit["http_status"] == 429 else "http_error", details=details
                )
            payload = json.loads(raw)
            docs = []
            for item in payload["results"]:
                text = reconstruct_abstract(item.get("abstract_inverted_index"))
                if not text:
                    continue
                docs.append(
                    DocumentInput(
                        title=item["title"],
                        url=item.get("doi") or item["id"],
                        external_id=item["id"],
                        version="citation:" + digest(item)[:24],
                        authors=[a.get("author", {}).get("display_name", "") for a in item.get("authorships", [])][:200],
                        published_on=item.get("publication_date"),
                        text=text,
                        text_kind="abstract",
                        doi=item.get("doi"),
                        referenced_works=item.get("referenced_works"),
                        reference_source=item["id"] if "referenced_works" in item else None,
                        full_text_url=(item.get("best_oa_location") or {}).get("pdf_url"),
                        license_note="OpenAlex metadata; publisher rights apply",
                        provenance={
                            "source": "openalex",
                            **({"is_retracted": item["is_retracted"]} if "is_retracted" in item else {}),
                            "open_access_urls": openalex_pdfs(item),
                            "venue": ((item.get("primary_location") or {}).get("source") or {}).get("display_name"),
                            "publication_type": item.get("type"),
                            "citation_seed": external_id,
                            "citation_direction": direction,
                            "retrieved_at": now(),
                        },
                    )
                )
            total = payload.get("meta", {}).get("count")
            known_total = type(total) is int and total >= 0
            has_more = total > page * limit if known_total else len(payload["results"]) >= limit
            details.update(
                returned=len(docs),
                returned_edges=len(payload["results"]),
                total_available=total if known_total else None,
                next_page=page + 1 if has_more else None,
                truncated=has_more,
                missing_abstract_count=len(payload["results"]) - len(docs),
            )
            if has_more and not payload["results"]:
                details["pagination_error"] = "empty_page_before_reported_end"
            return SearchResult("succeeded", docs, details)
        except (ValueError, KeyError, TypeError, OSError) as error:
            return acquisition_error(error, details)
        except httpx.HTTPError:
            return SearchResult("network_error", details=details)
