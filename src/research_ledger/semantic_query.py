"""Semantic Scholar's plain relevance and Boolean bulk dialects are distinct.

https://api.semanticscholar.org/api-docs/
Common AND/OR/ANDNOT syntax is compiled, never sent as plain relevance text.
The bulk API stems English terms in title/abstract; this is not literal local matching.
"""

import hashlib
import json
import re

from .arxiv_query import QueryError, parse_query

QUERY_VERSION = "s2-query-1"
STRUCTURED = re.compile(
    r'[:"()\[\]\\*“”|~]|(?:^|[\s()"])(?:AND|OR|NOT|ANDNOT|XOR|NEAR|WITHIN)(?=$|[\s()"])', re.I
)
NATIVE_OPERATOR = re.compile(r"(?:^|[\s(:])[+-]|(?<=\w)\+(?=\w)")


def structured_query(query):
    return isinstance(query, str) and bool(STRUCTURED.search(query) or NATIVE_OPERATOR.search(query))


def interpret_query(query, *, as_keywords=False):
    if not isinstance(query, str) or not query.strip():
        raise QueryError("empty_query")
    if len(query) > 2000:
        raise QueryError("query_too_long")
    if any(ord(c) < 32 and not c.isspace() for c in query):
        raise QueryError("unsupported_character")
    if not as_keywords:
        # The shared input grammar uses AND / OR / AND NOT, not native Lucene
        # symbols. Never erase unary '-' or quote '+' as if it were a word.
        # Quoted symbols and language names such as C++ remain literal terms.
        unquoted = re.sub(r'"[^"\\]*"', " ", query)
        if NATIVE_OPERATOR.search(unquoted):
            raise QueryError("unsupported_native_operator")
        if structured_query(query):
            return "bulk_boolean", render_query(parse_query(query, fields={"all"}))
    # The official relevance API warns hyphenated terms yield no matches.
    return "relevance_keywords", " ".join(query.replace("-", " ").split())


def render_query(node, *, negative=False):
    if node[0] == "term":
        _, _, value, wildcard = node
        if wildcard and not re.fullmatch(r"\w+", value):
            raise QueryError("unsupported_prefix_term")
        term = value + "*" if wildcard else '"' + value + '"'
        return ("-" if negative else "") + term
    operator, left, right = node
    if operator == "ANDNOT":
        lquery = render_query(left, negative=negative)
        rquery = render_query(right, negative=not negative)
        separator = " | " if negative else " + "
    else:
        lquery = render_query(left, negative=negative)
        rquery = render_query(right, negative=negative)
        is_or = (operator == "OR") != negative
        separator = " | " if is_or else " + "
    return "(" + lquery + separator + rquery + ")"


def query_fingerprint(mode, query, protocol):
    value = {
        "interpretation_version": QUERY_VERSION,
        "mode": mode,
        "query": query,
        "date_from": str(protocol.date_from),
        "date_to": str(protocol.date_to),
        "limit": protocol.max_results_per_query,
    }
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def legacy_query_audit(attempt):
    query = attempt.get("query") or ""
    return (
        attempt.get("source") == "semantic_scholar"
        and isinstance(query, str)
        and (structured_query(query) or "-" in query)
        and attempt.get("details", {}).get("query_interpretation_version") != QUERY_VERSION
    )
