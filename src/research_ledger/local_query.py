"""Local eligibility is distinct from ranking; malformed Boolean searches cannot succeed.

Plain discovery keywords retain BM25/CJK ranking, and legacy plain Run keywords
retain their recorded any-whitespace matching. Explicit syntax uses one bounded
Boolean tree in both workflows. No cross-field phrase is manufactured by joining
the title with body text. This is saved-text lexical coverage, never semantic recall.
"""

import re
import unicodedata

from .arxiv_query import QueryError, parse_query, render_query
from .research_index import rank_documents

QUERY_VERSION = "local-boolean-1"
STRUCTURED = re.compile(
    r'[:"()\[\]\\*“”]|(?:^|[\s()"])(?:AND|OR|NOT|ANDNOT|XOR|NEAR|WITHIN)(?=$|[\s()"])', re.I
)


def structured_query(query):
    return isinstance(query, str) and bool(STRUCTURED.search(query))


def legacy_query_audit(attempt):
    return (
        attempt.get("source") == "local"
        and structured_query(attempt.get("query"))
        and attempt.get("details", {}).get("query_interpretation_version") != QUERY_VERSION
    )


def query_error_details(error):
    return {
        "adapter_version": "local/0.2",
        "query_interpretation_version": QUERY_VERSION,
        "query_error": str(error),
        "request_sent": False,
        "returned": 0,
        "document_ids": [],
    }


def _fold(text):
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", text).casefold()).strip()


def _predicate(node):
    if node[0] == "term":
        _, field, value, wildcard = node
        value = _fold(value)
        # Unicode boundaries avoid RAG matching a fragment of 'fragment'. CJK
        # terms remain literal substrings, so 检索 can match 稠密检索.
        latin_left = value and value[0].isascii() and (value[0].isalnum() or value[0] == "_")
        latin_right = value and value[-1].isascii() and (value[-1].isalnum() or value[-1] == "_")
        pattern = re.compile(
            (r"(?<!\w)" if latin_left else "")
            + re.escape(value)
            + (r"\w*" if wildcard else "")
            + (r"(?!\w)" if latin_right or wildcard else "")
        )
        return lambda title, body: bool(pattern.search(title) or (field == "all" and pattern.search(body)))
    operator, left, right = node
    lmatch, rmatch = _predicate(left), _predicate(right)
    if operator == "OR":
        return lambda title, body: lmatch(title, body) or rmatch(title, body)
    if operator == "ANDNOT":
        return lambda title, body: lmatch(title, body) and not rmatch(title, body)
    return lambda title, body: lmatch(title, body) and rmatch(title, body)


def _positive_terms(node):
    if node[0] == "term":
        return [node[2]]
    operator, left, right = node
    return _positive_terms(left) + ([] if operator == "ANDNOT" else _positive_terms(right))


def search_local(docs, query, *, legacy_plain=False, as_keywords=False):
    """Return matches and fixed audit metadata. Callers retain their date/snapshot bounds."""
    details = {
        "adapter_version": "local/0.2",
        "query_interpretation_version": QUERY_VERSION,
        "query_input_kind": "research_question" if as_keywords else "explicit_query",
        "ranking_scope": "lexical_only_no_semantic_embeddings",
        "ranking_limitation": "仅检索已保存文本；用词不同或未保存的内容可能漏检，未命中不等于不存在。",
    }
    if not isinstance(query, str) or not query.strip():
        raise QueryError("empty_query")
    if len(query) > 2000:
        raise QueryError("query_too_long")
    if any(ord(c) < 32 and not c.isspace() for c in query):
        raise QueryError("unsupported_character")
    if as_keywords or not structured_query(query):
        if legacy_plain:
            matches = [
                d
                for d in docs
                if any(
                    term in (d.content["title"] + " " + d.text).casefold()
                    for term in query.casefold().split()
                )
            ]
            return matches, {**details, "matching": "any_whitespace_term_casefold"}
        return rank_documents(docs, query), {**details, "matching": "bm25_title_boost/2+cjk_bigrams"}
    if "“" in query or "”" in query:
        raise QueryError("unsupported_quote_style")
    tree = parse_query(query, fields={"all", "ti"})
    predicate = _predicate(tree)
    matches = [d for d in docs if predicate(_fold(d.content["title"]), _fold(d.text))]
    # Ranking must never discard eligible phrases composed of stopwords or a
    # one-character Latin term. Keep unranked exact matches in a stable tail.
    ranked = rank_documents(matches, " ".join(_positive_terms(tree)))
    ranked_ids = {d.id for d in ranked}
    remaining = sorted((d for d in matches if d.id not in ranked_ids), key=lambda d: d.id or d.external_id)
    return ranked + remaining, {
        **details,
        "matching": "boolean_filter_then_bm25/1",
        "compiled_query": render_query(tree),
        "implicit_operator": "AND",
    }
