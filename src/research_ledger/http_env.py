"""Make outbound HTTP clients survive a malformed proxy environment.

``httpx`` builds its proxy mounts from ``NO_PROXY`` by parsing every comma-separated
entry as a URL pattern. A bracketed IPv6 literal such as ``[::1]`` therefore raises
``InvalidURL: Invalid port: ':1]'`` **while the client is being constructed** — before
any request is sent. Every model call and every source request then fails, and the
job is recorded as ``external_call_failed`` even though the provider is reachable.

Common ``NO_PROXY`` values include exactly that spelling, so this is an ordinary local
misconfiguration that must not be able to fail an investigation. We repair the value
once per process: bare IPv6 entries (bracketed or not) are dropped from ``NO_PROXY``,
which keeps hostname-based exclusions and proxy support intact. Connecting directly to
an address that was already meant to bypass the proxy is still a direct connection.
"""

import os

MARKER = "RESEARCH_LEDGER_NO_PROXY_REPAIRED"
_VARIABLES = ("NO_PROXY", "no_proxy")


def _comparable(name):
    return name.lower().replace("-", "_")


def _is_ipv6_literal(entry):
    """True for entries httpx cannot parse as a URL pattern (bare IPv6 literals)."""
    stripped = entry.strip()
    if not stripped:
        return False
    candidate = stripped.strip("[]")
    if candidate.count(":") < 2:
        return False
    return all(char in "0123456789abcdefABCDEF:." for char in candidate)


def sanitize_no_proxy(value):
    """Remove entries httpx cannot parse, keeping every usable exclusion."""
    entries = [part for part in str(value or "").split(",") if part.strip()]
    kept = [part for part in entries if not _is_ipv6_literal(part)]
    return ",".join(kept), len(entries) - len(kept)


def repair_proxy_environment(environ=None):
    """Repair NO_PROXY in place once. Returns the entries dropped (0 when already fine)."""
    environ = os.environ if environ is None else environ
    if environ.get(MARKER):
        return 0
    dropped = 0
    for name in _VARIABLES:
        if name in environ:
            cleaned, removed = sanitize_no_proxy(environ.get(name))
            if removed:
                environ[name] = cleaned
                dropped += removed
    environ[MARKER] = "1"
    return dropped
