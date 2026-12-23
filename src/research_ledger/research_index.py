"""Deterministic work identity, lexical retrieval and evidence excerpts."""

import json
import math
import re
import unicodedata
from collections import Counter
from pathlib import Path
from urllib.parse import unquote, urlsplit

from .source_identity import explicit_identifier, identifier_audit

JOURNAL_METRICS = json.loads(Path(__file__).with_name("journal_metrics.json").read_text(encoding="utf8"))


def citation_fields(content):
    """Keep the journal metric's reporting year separate from the paper's publication year."""
    meta = content.get("provenance", {})
    year = str(content.get("published_on") or meta.get("year") or "")[:4]
    doi = content.get("doi")
    identity = explicit_identifier(doi or content.get("url"))
    if identity and identity[0] == "doi":
        doi = identity[1]
    venue = meta.get("venue") or JOURNAL_METRICS["venue_by_doi"].get(doi)
    kind = meta.get("publication_type")
    if not kind and (meta.get("source") == "arxiv" or (doi or "").lower().startswith("10.48550/arxiv.")
                     or content.get("arxiv_id") and not venue):
        kind = "preprint"
    fields = dict(year=int(year) if year.isdigit() else None, doi=doi, venue=venue, publication_type=kind,
                  impact_factor=None, impact_factor_year=None, impact_factor_source=None)
    if kind in {"preprint", "conference-paper", "conference-abstract", "dissertation", "book", "book-chapter"}:
        fields["impact_factor_applicable"] = False
        return fields
    metric = JOURNAL_METRICS["journals"].get(venue)
    if metric:
        fields.update(impact_factor=metric["impact_factor"], impact_factor_year=JOURNAL_METRICS["year"],
                      impact_factor_source=metric["source"])
    else:
        for label in meta.get("quality_labels") or []:
            match = re.fullmatch(r"IF\s+(\d+(?:\.\d+)?)", label)
            if match:
                fields.update(impact_factor=float(match[1]), impact_factor_source=meta.get("source"))
                break
    return fields


STOP = {
    "and",
    "or",
    "not",
    "the",
    "with",
    "for",
    "from",
    "this",
    "that",
    "under",
    "using",
    "based",
    "into",
    "are",
    "has",
    "have",
    "its",
    "can",
    "was",
    "were",
}


CJK = r"\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
LATIN = re.compile(r"[a-z0-9]+")
CJK_RUN = re.compile(f"[{CJK}]+")
LATIN_OR_CJK = re.compile(f"[a-z0-9]+|[{CJK}]+")


def tokens(text):
    """Words for Latin script, character bigrams for CJK.

    Indexing each CJK character separately made every Chinese document look like it
    overlapped every Chinese query (a document about 面食 matched a query about 面试),
    which destroys local ranking for exactly the language this product is used in.
    Bigrams carry word-order information, so 稠密检索 matches 检索 but not 检索引擎,
    without shipping a dictionary-based segmenter. A one-character CJK run keeps its
    single character so single-character queries still match something.
    """
    folded = text.casefold()
    result = []
    for match in LATIN_OR_CJK.finditer(folded):
        value = match.group()
        if value[0] in "0123456789" or LATIN.fullmatch(value):
            if value not in STOP and len(value) > 1:
                result.append(value)
            continue
        if len(value) == 1:
            result.append(value)
            continue
        result.extend(value[i : i + 2] for i in range(len(value) - 1))
    return result


def identifiers(doc):
    c = doc.content
    if identifier_audit(c, doc.external_id)["status"] == "conflict":
        # Keep this immutable provider version, but do not let disputed aliases
        # join unrelated provider IDs into one transitive work group.
        return {"id:" + doc.external_id}
    ids = set()
    doi = c.get("doi") or ""
    if not doi and urlsplit(c.get("url", "")).hostname in {"doi.org", "dx.doi.org"}:
        doi = c["url"]
    if doi:
        doi = unquote(re.sub(r"^https?://(?:dx\.)?doi.org/", "", doi.strip().casefold()))
        doi = re.sub(r"^doi:\s*", "", doi).strip()
        ids.add("doi:" + doi)
        # arXiv's DataCite DOI encodes its identifier, not a separate publication.
        if doi.startswith("10.48550/arxiv."):
            ids.add("arxiv:" + re.sub(r"v\d+$", "", doi[len("10.48550/arxiv.") :]))
    aid = c.get("arxiv_id") or (doc.external_id[6:] if doc.external_id.startswith("arxiv:") else "")
    if aid:
        ids.add("arxiv:" + re.sub(r"v\d+$", "", aid).casefold())
    for url in (c.get("url"), c.get("full_text_url")):
        identity = explicit_identifier(url)
        if identity and identity[0] == "arxiv":
            ids.add("arxiv:" + identity[1])
    ids.add("id:" + doc.external_id)
    # Titles alone cannot establish identity: suppressing a namesake loses evidence.
    # Cross-source grouping requires a shared DOI, arXiv ID or provider identifier.
    return ids


def bibliography_key(doc):
    """A scheduling hint, never an assertion of work identity."""
    c = doc.content
    title = title_key(unicodedata.normalize("NFKC", c.get("title", "")))
    authors = tuple(title_key(unicodedata.normalize("NFKC", a)) for a in c.get("authors", []))
    if len(title) < 20 or len(authors) < 2 or any(not a for a in authors):
        return None
    return title, authors


def diverse_comparison_order(ordered, compared, reviewed_relations=()):
    """Spend bounded comparisons on different leads first, retaining every version.

    Same title + ordered authors is insufficient to suppress evidence. It only
    defers an apparent repeat behind other leads. A later full-text/new version
    remains eligible, including when the earlier comparison used an abstract.
    """
    preferred, deferred, records = [], [], []
    seen = list(compared)
    relations = {
        frozenset((r["left_id"], r["right_id"])): r
        for r in reviewed_relations
        if r.get("sources_unchanged") and r.get("decision") in {"same_work", "distinct_work"}
    }
    for doc in ordered:
        reviewed = None
        match = next((d for d in seen if identifiers(doc) & identifiers(d)), None)
        basis = "shared_identifier" if match else None
        if match is None:
            for prior in seen:
                relation = relations.get(frozenset((doc.id, prior.id)))
                if relation and relation["decision"] == "same_work":
                    match, reviewed, basis = prior, relation, "member_reviewed_same_work"
                    break
        key = bibliography_key(doc)
        if match is None and key:
            match = next(
                (
                    d
                    for d in seen
                    if bibliography_key(d) == key
                    and relations.get(frozenset((doc.id, d.id)), {}).get("decision") != "distinct_work"
                ),
                None,
            )
            basis = "same_title_and_ordered_authors" if match else None
        if match:
            deferred.append(doc)
            records.append(
                {
                    "document_id": doc.id,
                    "related_document_id": match.id,
                    "basis": basis,
                    "identity_confirmed": basis == "shared_identifier",
                    "reviewed_relation": {"id": reviewed["id"], "revision": reviewed["revision"]}
                    if reviewed
                    else None,
                    "action": "deferred_after_other_leads_not_removed",
                }
            )
        else:
            preferred.append(doc)
        seen.append(doc)
    return preferred + deferred, records


def suspected_work_duplicates(docs):
    """Expose unresolved bibliographic matches separately from identifier groups."""
    groups = {}
    for doc in docs:
        key = bibliography_key(doc)
        if key:
            groups.setdefault(key, []).append(doc)
    return [
        {
            "title": group[0].content["title"],
            "document_ids": [d.id for d in group],
            "basis": "same_title_and_ordered_authors",
            "identity_confirmed": False,
        }
        for group in groups.values()
        if len(work_groups(group)) > 1
    ]


def work_groups(docs):
    groups = []
    for doc in docs:
        identity = identifiers(doc)
        matches = [g for g in groups if identity & g[0]]
        if matches:
            target = matches[0]
            target[0].update(identity)
            target[1].append(doc)
            for other in matches[1:]:
                target[0].update(other[0])
                target[1].extend(other[1])
                groups.remove(other)
        else:
            groups.append([identity, [doc]])
    return [g[1] for g in groups]


def rank_documents(docs, query):
    query_terms = set(tokens(query))
    if not query_terms or not docs:
        return []
    bags = [Counter(tokens(d.content["title"] + " " + d.content["title"] + " " + d.text)) for d in docs]
    lengths = [sum(b.values()) for b in bags]
    average = sum(lengths) / max(1, len(lengths)) or 1
    df = Counter(t for b in bags for t in query_terms if t in b)
    scored = []
    for doc, bag, size in zip(docs, bags, lengths, strict=True):
        score = sum(
            math.log(1 + (len(docs) - df[t] + 0.5) / (df[t] + 0.5))
            * bag[t]
            * 2.2
            / (bag[t] + 1.2 * (0.25 + 0.75 * size / average))
            for t in query_terms
            if bag[t]
        )
        if score:
            scored.append((score, doc))
    return [doc for _, doc in sorted(scored, key=lambda x: (-x[0], x[1].id or x[1].external_id))]


def representatives(docs, query):
    result, duplicates = [], []
    for group in work_groups(docs):
        result.append(
            max(
                group, key=lambda d: (d.content["text_kind"] == "full_text", len(d.text), d.imported_at or "")
            )
        )
        if len(group) > 1:
            duplicates.append([d.id for d in group])
    ranked = rank_documents(result, query)
    return ranked + [d for d in result if d not in ranked], duplicates


def saved_full_text_versions(documents, full_texts):
    """Link saved body versions by validated identifiers, never by title similarity."""
    bodies = [
        doc
        for doc in full_texts
        if doc.content.get("text_kind") == "full_text"
        and doc.content.get("kind") in {"paper", "technical_report"}
        and doc.text.strip()
        and identifier_audit(doc.content, doc.external_id)["status"] != "conflict"
    ]
    links = []
    for parent in documents:
        if (
            parent.content.get("kind") not in {"paper", "technical_report"}
            or parent.content.get("text_kind") == "full_text"
            or identifier_audit(parent.content, parent.external_id)["status"] == "conflict"
        ):
            continue
        aliases = identifiers(parent)
        matches = [doc for doc in bodies if doc.id != parent.id and aliases & identifiers(doc)]
        if not matches:
            continue
        body = max(matches, key=lambda doc: (len(doc.text), doc.imported_at or "", doc.id))
        links.append(
            {
                "parent_document_id": parent.id,
                "document_id": body.id,
                "shared_identifiers": sorted(aliases & identifiers(body)),
                "source_text_hash": body.text_hash,
                "source_parse_hash": body.parse_hash,
                "operation": "reuse_saved_full_text",
                "external_request_sent": False,
            }
        )
    return links


def select_analysis_materials(docs, query, limit, *, diversify=True, reviewed_relations=()):
    """Allocate reading slots, retaining all versions and uncertain identities.

    Identifier grouping is unchanged. Bibliographic resemblance only delays a
    version of the same text kind; it never hides a full-text/abstract change.
    Frozen baselines and collection-only requests keep their original ranking.
    """
    ranked, duplicates = representatives(docs, query)
    deferred, protected = [], []
    ordered = ranked
    if diversify and len(ranked) > limit:
        _, records = diverse_comparison_order(ranked, [], reviewed_relations)
        by_id = {doc.id: doc for doc in ranked}
        for record in records:
            doc, related = by_id[record["document_id"]], by_id[record["related_document_id"]]
            if doc.content["text_kind"] != related.content["text_kind"]:
                protected.append({**record, "action": "kept_for_reading_scope_difference"})
            else:
                deferred.append(record)
        later = {record["document_id"] for record in deferred}
        ordered = [doc for doc in ranked if doc.id not in later] + [doc for doc in ranked if doc.id in later]
    if diversify:
        ordered = sorted(ordered, key=lambda doc: doc.content.get("text_kind") != "full_text")
    chosen = ordered[:limit]
    return (
        chosen,
        duplicates,
        {
            "protocol": "analysis-material-selection-1",
            "strategy": "distinct_leads_first" if diversify and len(ranked) > limit else "rank_order",
            "limit": limit,
            "input_document_count": len(docs),
            "candidate_count": len(ranked),
            "selected_document_ids": [doc.id for doc in chosen],
            "unselected_document_ids": [doc.id for doc in ordered[limit:]],
            "version_deferrals": deferred,
            "reading_scope_protected": protected,
            "distinct_work_identity_certified": False,
            "scope": "Fetched, scope-eligible representative versions only; not field-wide coverage",
        },
    )


def excerpts(doc, question, limit=18000):
    """Select source windows with exact offsets; preserve the entire immutable source."""
    if len(doc.text) <= limit:
        return [{"start": 0, "end": len(doc.text), "text": doc.text}]
    terms = set(tokens(question))
    windows = [(i, doc.text[i : i + 3000]) for i in range(0, len(doc.text), 3000)]
    # Titles and bibliographies repeat topic terms. Reserve space for the paper's
    # own reported comparisons, especially for short, cross-language questions.
    results = re.compile(r"\b(?:fig(?:ure)?\.?|table)\s+(?:\d+|[ivx]+)\b|[图表]\s*\d+", re.I)
    ratios = re.compile(r"(?<![\d./])\d+\s*/\s*\d+(?![\d/]|\.\d)")
    requested = {re.sub(r"\s", "", m) for m in ratios.findall(question)}
    references = re.search(r"(?im)^\s*(?:R\s*EFERENCES|参考文献)\s*$", doc.text)
    scores = [
        (
            len(terms & set(tokens(text)))
            + (2 if any(w in text.lower() for w in ["limitation", "conclusion", "experiment"]) else 0)
            + min(4, len(results.findall(text)))
            + (4 * len(requested & {re.sub(r"\s", "", m) for m in ratios.findall(text)}) if requested else 0)
            + (2 if re.search(r"(?im)^.{0,12}(?:(?:simulation|experimental|numerical)\s+)?results\b|实验结果|仿真结果", text) else 0)
            - (6 if references and i >= references.start() else 0),
            i,
            text,
        )
        for i, text in windows
    ]
    selected = sorted(
        sorted(scores, key=lambda x: (-x[0], x[1]))[: max(1, limit // 3000)], key=lambda x: x[1]
    )
    return [{"start": i, "end": i + len(text), "text": text} for _, i, text in selected]


def comparison_windows(doc, candidate, limit=18000):
    """Reserve source coverage per facet so common task terms cannot hide constraints."""
    if len(doc.text) <= limit:
        return [{"start": 0, "end": len(doc.text), "text": doc.text}]
    selected = {}
    facets = candidate.get("facets", {})
    for key in ("constraints", "target_outcome", "core_mechanism", "population_data", "task", "setting"):
        query = facets.get(key, "")
        if query:
            window = excerpts(doc, query, 3000)[0]
            selected[window["start"]] = window
        if len(selected) >= limit // 3000:
            break
    for window in excerpts(doc, " ".join(str(v) for v in facets.values()), limit):
        if len(selected) >= limit // 3000:
            break
        selected.setdefault(window["start"], window)
    return [selected[start] for start in sorted(selected)]


def locate_quote(text, quote):
    """Recover unique PDF whitespace differences; never change letters or punctuation.

    Returned evidence always contains the exact stored source, not model wording.
    Ambiguity, paraphrases, missing words and hyphen changes are rejected.
    """
    if text.count(quote) == 1:
        start = text.index(quote)
        return start, start + len(quote), False
    if not quote.strip() or text.count(quote) > 1:
        raise ValueError("source_quote_not_unique_or_missing")
    matches = list(re.finditer(r"\S+", text))
    canonical_parts, positions = [], []
    previous = None
    for match in matches:
        if previous:
            gap = text[previous.end() : match.start()]
            # Preserve the printed hyphen, but restore a PDF line break after it.
            join_hyphen = previous.group().endswith("-") and ("\n" in gap or "\r" in gap)
            if not join_hyphen:
                canonical_parts.append(" ")
                positions.append(match.start() - 1)
        canonical_parts.append(match.group())
        positions.extend(range(match.start(), match.end()))
        previous = match
    canonical = "".join(canonical_parts)
    target = " ".join(quote.split())
    if canonical.count(target) != 1:
        raise ValueError("source_quote_not_unique_or_missing")
    offset = canonical.index(target)
    # Map normalized character positions back to original source coordinates.
    start, end = positions[offset], positions[offset + len(target) - 1] + 1
    return start, end, True


def evidence_catalog(text, windows):
    """Stable, exact source passages that the model can cite without retyping PDF text."""
    result = []
    for window in windows:
        start = window["start"]
        while start < window["end"]:
            end = min(start + 700, window["end"])
            if end < window["end"]:
                boundary = max(text.rfind("\n", start + 300, end), text.rfind(". ", start + 300, end))
                if boundary > start:
                    end = boundary + 1
            if text[start:end].strip():
                result.append(
                    {"segment_id": f"s{len(result)}", "start": start, "end": end, "quote": text[start:end]}
                )
            start = end
    return result


def title_key(text):
    return "".join(c for c in text.casefold() if c.isalnum())


def locate_title(text, title):
    """Resolve formatting-only title variants for retrieval leads, NOT evidence.

    Bibliographies change capitalization, punctuation and PDF line hyphenation.
    Require the entire letter/digit sequence exactly once and keep original offsets.
    Scientific quotes still use the stricter locate_quote implementation.
    """
    positions, normalized = [], []
    for index, char in enumerate(text):
        for folded in char.casefold():
            if folded.isalnum():
                normalized.append(folded)
                positions.append(index)
    haystack, needle = "".join(normalized), title_key(title)
    if len(needle) < 10 or haystack.count(needle) != 1:
        raise ValueError("title_not_unique_in_source")
    start = haystack.index(needle)
    return positions[start], positions[start + len(needle) - 1] + 1
