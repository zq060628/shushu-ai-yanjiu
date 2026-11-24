"""Bounded arXiv query compilation; unsupported syntax never becomes a narrower search.

Grammar: OR has lower precedence than AND/ANDNOT; adjacency means AND.
NOT after a positive expression (including AND NOT) means ANDNOT. Leading NOT,
field groups, ranges and other search-engine dialects are rejected explicitly.
https://info.arxiv.org/help/api/user-manual.html#51-details-of-query-construction
"""

import re

FIELDS = {"all", "ti", "au", "abs", "co", "jr", "cat", "rn", "id"}
OPERATORS = {"AND", "OR", "ANDNOT", "NOT"}
TOKEN = re.compile(r'\s*("[^"\\]*"|[()]|[^\s()"\\]+)')
TERM = re.compile(r"[\w.+/#'-]+\*?\Z")
QUERY_VERSION = "arxiv-boolean-1"


class QueryError(ValueError):
    """Only fixed, public diagnostic codes are raised."""


def compile_query(query):
    return render_query(parse_query(query))


def parse_query(query, *, fields=None):
    """Bounded syntax tree; each consumer declares its own allowed fields/semantics."""
    if not isinstance(query, str) or not query.strip():
        raise QueryError("empty_query")
    if len(query) > 2000:
        raise QueryError("query_too_long")
    if any(ord(c) < 32 and not c.isspace() for c in query):
        raise QueryError("unsupported_character")
    tokens, cursor = [], 0
    while cursor < len(query.rstrip()):
        match = TOKEN.match(query, cursor)
        if not match:
            raise QueryError("invalid_quote_or_escape")
        tokens.append(match[1])
        cursor = match.end()
        if len(tokens) > 128:
            raise QueryError("too_many_tokens")
    parser = _Parser(tokens, FIELDS if fields is None else fields)
    result = parser.expression()
    if parser.peek() is not None:
        raise QueryError("unmatched_parenthesis")
    return result


def render_query(node):
    if node[0] == "term":
        _, field, value, wildcard = node
        return f"{field}:{value}*" if wildcard else f'{field}:"{value}"'
    operator, left, right = node
    return f"({render_query(left)} {operator} {render_query(right)})"


class _Parser:
    def __init__(self, tokens, fields):
        self.tokens, self.index = tokens, 0
        self.fields = fields

    def peek(self):
        return self.tokens[self.index] if self.index < len(self.tokens) else None

    def take(self):
        value = self.peek()
        self.index += 1
        return value

    def expression(self, depth=0):
        if depth > 16:
            raise QueryError("nesting_limit")
        value = self.conjunction(depth)
        while (self.peek() or "").upper() == "OR":
            self.take()
            value = ("OR", value, self.conjunction(depth))
        return value

    def conjunction(self, depth):
        value = self.primary(depth)
        while self.peek() is not None and self.peek().upper() not in {"OR", ")"}:
            operator = self.peek().upper()
            if operator in {"AND", "ANDNOT", "NOT"}:
                self.take()
                if operator == "AND" and (self.peek() or "").upper() == "NOT":
                    self.take()
                    operator = "ANDNOT"
                elif operator == "NOT":
                    operator = "ANDNOT"
            else:
                operator = "AND"
            value = (operator, value, self.primary(depth))
        return value

    def primary(self, depth):
        token = self.take()
        if token is None or token.upper() in OPERATORS or token == ")":
            raise QueryError("expected_search_term")
        if token.upper() in {"XOR", "NEAR", "WITHIN"}:
            raise QueryError("unsupported_operator")
        if token == "(":
            value = self.expression(depth + 1)
            if self.take() != ")":
                raise QueryError("unmatched_parenthesis")
            return value
        field = "all"
        if not token.startswith('"') and ":" in token:
            field, token = token.split(":", 1)
            field = field.lower()
            if field not in self.fields:
                raise QueryError("unsupported_field")
            if not token:
                token = self.take()
                if token is None or token.upper() in OPERATORS or token in {"(", ")"}:
                    raise QueryError("expected_field_term")
        if token.startswith('"'):
            value = token[1:-1].strip()
            if not value:
                raise QueryError("empty_phrase")
            return ("term", field, value, False)
        if not TERM.fullmatch(token) or token.startswith("-"):
            raise QueryError("unsupported_term_syntax")
        return ("term", field, token[:-1] if token.endswith("*") else token, token.endswith("*"))
