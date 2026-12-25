"""Public copies of a paper, resolved by identifiers only."""

import json
import re
from urllib.parse import quote, urlsplit

import httpx

from .source_identity import ARXIV, explicit_identifier
from .research_index import title_key


def openalex_doi_filter(query):
    identity = explicit_identifier(query)
    if identity and identity[0] == "doi":
        return "doi:https://doi.org/" + identity[1]


def openalex_pdfs(record):
    locations = [record.get("best_oa_location"), *(record.get("locations") or [])]
    return list(dict.fromkeys(
        loc["pdf_url"] for loc in locations if isinstance(loc, dict)
        and loc.get("is_oa") is not False and isinstance(loc.get("pdf_url"), str) and loc["pdf_url"]
    ))


def paper_ids(source):
    doi = aid = None
    for key in ("arxiv_id", "doi", "url", "full_text_url", "external_id"):
        value = source.get(key)
        identity = explicit_identifier(value)
        if not identity:
            continue
        kind, normalized = identity
        if kind == "doi":
            doi = normalized
            if doi.startswith("10.48550/arxiv.") and not aid:
                aid = doi.removeprefix("10.48550/arxiv.")
        elif not aid or key in {"url", "full_text_url"} and not re.search(r"v\d+$", aid):
            # Retain the requested arXiv version, including legacy category/number identifiers.
            candidate = re.sub(r"^arxiv:", "", value, flags=re.I)
            if value.lower().startswith(("https://", "http://")):
                candidate = urlsplit(value).path[5:].removesuffix(".pdf")
            aid = candidate if ARXIV.fullmatch(candidate) else normalized
    return doi, aid


def known_links(source):
    _, aid = paper_ids(source)
    direct = source.get("full_text_url")
    if direct and not (aid and urlsplit(direct).path.startswith("/abs/")):
        yield direct
    if aid:
        yield "https://arxiv.org/pdf/" + aid
    for url in source.get("provenance", {}).get("open_access_urls", []):
        if isinstance(url, str):
            yield url
    url = source.get("url")
    if url and urlsplit(url).path.lower().endswith(".pdf"):
        yield url


def alternate_links(client, source, attempts):
    """Consult indexes lazily, after the saved public URLs have failed."""
    doi, aid = paper_ids(source)
    external = source.get("external_id", "")
    if doi or re.fullmatch(r"https://openalex.org/W\d+", external):
        key = "https://doi.org/" + quote(doi, safe="/") if doi else external.rsplit("/", 1)[1]
        url = "https://api.openalex.org/works/" + key + "?select=id,doi,locations,best_oa_location"
        if client.settings.openalex_api_key:
            url += "&api_key=" + quote(client.settings.openalex_api_key, safe="")
        record = _lookup(client, "openalex", url, attempts)
        if record and (explicit_identifier(record.get("doi")) == ("doi", doi) if doi else record.get("id") == external):
            for pdf in openalex_pdfs(record):
                yield pdf
                path = urlsplit(pdf)
                pmc = re.match(r"/articles/(PMC\d+)/", path.path)
                if doi and pmc and path.hostname == "pmc.ncbi.nlm.nih.gov":
                    # A PMC PDF link may return an HTML page. Only the archive's own
                    # metadata can attest that this specific version is an open copy.
                    version = pmc[1] + ".1"
                    key = f"{version}/{version}"
                    bucket = "https://pmc-oa-opendata.s3.amazonaws.com/"
                    meta = _lookup(client, "pmc", bucket + key + ".json", attempts)
                    if (meta.get("pmcid") == pmc[1] and meta.get("version") == 1
                            and (meta.get("doi") or "").casefold() == doi
                            and meta.get("is_pmc_openaccess") is True and meta.get("is_retracted") is False
                            and (meta.get("pdf_url") or "").split("?")[0] == f"s3://pmc-oa-opendata/{key}.pdf"):
                        yield bucket + key + ".pdf"
    if doi or external.startswith("s2:"):
        key = "DOI:" + quote(doi, safe="/") if doi else quote(external[3:], safe="")
        url = "https://api.semanticscholar.org/graph/v1/paper/" + key + "?fields=externalIds,openAccessPdf"
        token = client.settings.semantic_scholar_api_key
        record = _lookup(client, "semantic_scholar", url, attempts, {"x-api-key": token} if token else None)
        ids = record.get("externalIds") or {}
        matched = explicit_identifier(ids.get("DOI")) == ("doi", doi) if doi else record.get("paperId") == external[3:]
        if matched:
            pdf = (record.get("openAccessPdf") or {}).get("url")
            if pdf:
                yield pdf
            preprint = ids.get("ArXiv")
            if not aid and preprint and ARXIV.fullmatch(preprint):
                yield "https://arxiv.org/pdf/" + preprint
    if doi and not aid and source.get("title"):
        item = openaire_record(client, doi, source["title"], attempts)
        copies = (item.get("children") or {}).get("instance", [])
        for copy in copies if isinstance(copies, list) else [copies]:
            if (copy.get("accessright") or {}).get("@classid") in {"CLOSED", "RESTRICTED", "EMBARGO"}:
                continue
            link = copy.get("fulltext")
            if isinstance(link, dict):
                pdf = link.get("$", "")
                if pdf.startswith("https://") and urlsplit(pdf).path.lower().endswith(".pdf"):
                    edition = (copy.get("instancetype") or {}).get("@classname") or "repository copy"
                    source.setdefault("archive_editions", {})[pdf] = edition
                    yield pdf


def openaire_record(client, doi, title, attempts):
    lookup = "https://api.openaire.eu/search/publications?format=json&doi=" + quote(doi, safe="/")
    data = _lookup(client, "openaire", lookup, attempts)
    records = ((data.get("response") or {}).get("results") or {}).get("result") or []
    for record in records if isinstance(records, list) else [records]:
        item = record.get("metadata", {}).get("oaf:entity", {}).get("oaf:result", {})
        if (item.get("bestaccessright") or {}).get("@classid") != "OPEN":
            continue
        ids = item.get("pid", [])
        titles = item.get("title", [])
        if not any(p.get("@classid") == "doi" and (p.get("$") or "").casefold() == doi.casefold()
                   for p in (ids if isinstance(ids, list) else [ids])):
            continue
        if any(title_key(t.get("$") or "") == title_key(title)
               for t in (titles if isinstance(titles, list) else [titles])):
            return item
    return {}


def _lookup(client, provider, url, attempts, headers=None):
    # Only the fixed index origin receives its own key. Do not log the URL or follow API redirects.
    try:
        raw, _, audit = client.fetch(url, headers, snapshot=False)
        attempts.append({"provider": provider, "http_status": audit["http_status"]})
        if audit["http_status"] == 200:
            result = json.loads(raw)
            if isinstance(result, dict):
                return result
    except (ValueError, OSError, httpx.HTTPError):
        attempts.append({"provider": provider, "status": "lookup_failed"})
    return {}
