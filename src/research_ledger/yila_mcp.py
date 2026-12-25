"""Yila's public OAuth client and the two MCP tools used by the survey workflow."""
import base64
import hashlib
import json
import os
import re
import secrets
import time
from pathlib import Path
from urllib.parse import urlencode
from uuid import NAMESPACE_URL, UUID, uuid5

import httpx
from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import PlainTextResponse

from .db import Project
from .providers import SearchResult
from .schemas import DocumentInput
from .services import DomainError, require_member

MCP = "https://yila.ai/api/mcp"
AUTH = "https://yila.ai/api/auth/oauth2/"
SCOPE = "yila:tools offline_access"
COOKIE = "ledger_yila_login"


def _account_path(settings, actor):
    return Path(settings.source_config_dir) / "yila" / f"{UUID(actor)}.json"


def token_path(settings, actor):
    path = _account_path(settings, actor)
    if path.is_file():
        return path
    # Older workbenches saved one <project>.<actor>.json per conversation.
    return max(path.parent.glob(f"*.{path.name}"), default=path,
               key=lambda p: (p.stat().st_mtime_ns, p.name))


def _save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix("." + secrets.token_hex(12))
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf8") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def _exchange(path, client_id, **grant):
    r = httpx.post(AUTH + "token", data={"client_id": client_id, "resource": MCP, **grant}, timeout=15)
    r.raise_for_status()
    body = r.json()
    token = dict(client_id=client_id, access_token=body["access_token"],
                 refresh_token=body.get("refresh_token") or grant.get("refresh_token"),
                 expires=time.time() + int(body.get("expires_in", 3600)))
    _save(path, token)
    return token


def routes(settings, db_session, actor):
    router = APIRouter()
    pending = {}
    endpoint = "/api/projects/{project_id}/yila"

    @router.get(endpoint)
    def status(project_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        return {"authorized": token_path(settings, user.id).is_file()}

    @router.post(endpoint + "/check")
    def check(project_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id, write=True)
        if not session.get(Project, project_id).config.get("allow_external_queries"):
            raise DomainError("public_search_disabled", 403)
        client = Yila(token_path(settings, user.id))
        try:
            client.initialize()
        except (httpx.HTTPError, ValueError, OSError, KeyError, TypeError, AttributeError):
            return {"search_available": False}
        return {"search_available": True}

    @router.delete(endpoint)
    def disconnect(project_id: str, user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id)
        for state, entry in list(pending.items()):
            if entry["actor"] == user.id:
                pending.pop(state, None)
        path = _account_path(settings, user.id)
        for legacy in path.parent.glob(f"*.{path.name}"):
            legacy.unlink(missing_ok=True)
        path.unlink(missing_ok=True)
        return {"authorized": False}

    @router.post(endpoint + "/connect")
    def connect(project_id: str, request: Request, response: Response,
                user=Depends(actor), session=Depends(db_session)):
        require_member(session, project_id, user.id, write=True)
        if not session.get(Project, project_id).config.get("allow_external_queries"):
            raise DomainError("public_search_disabled", 403)
        callback = request.url_for("yila_callback")
        if callback.scheme != "https" and callback.hostname not in {"127.0.0.1", "localhost", "::1"}:
            raise DomainError("yila_https_required", 400)
        try:
            registration = httpx.post(AUTH + "register", timeout=15, json={
                "client_name": "Research Ledger", "redirect_uris": [str(callback)],
                "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"],
                "token_endpoint_auth_method": "none", "scope": SCOPE})
            registration.raise_for_status()
            client = registration.json()["client_id"]
        except (httpx.HTTPError, ValueError, KeyError):
            raise DomainError("yila_registration_failed", 502)
        for key, entry in list(pending.items()):
            if entry["expires"] < time.time():
                pending.pop(key, None)
        verifier, state, nonce = (secrets.token_urlsafe(32) for _ in range(3))
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        pending[state] = dict(project=project_id, actor=user.id, expires=time.time()+600, client=client,
                              callback=str(callback), verifier=verifier, nonce=nonce)
        response.set_cookie(COOKIE, nonce, path=callback.path, httponly=True, samesite="lax",
                            secure=callback.scheme == "https", max_age=600)
        return {"url": AUTH + "authorize?" + urlencode(dict(
            client_id=client, redirect_uri=str(callback), scope=SCOPE, resource=MCP, response_type="code",
            code_challenge=challenge, code_challenge_method="S256", state=state))}

    @router.get("/api/yila/callback", response_class=PlainTextResponse)
    def yila_callback(request: Request, state: str, code: str = "", session=Depends(db_session)):
        item = pending.get(state)
        if (not item or item["expires"] < time.time()
                or not secrets.compare_digest(item["nonce"], request.cookies.get(COOKIE, ""))
                or pending.pop(state, None) is None):
            return PlainTextResponse("连接已过期，请从工作台重新连接 Yila。", 400)
        project, uid = item["project"], item["actor"]
        require_member(session, project, uid, write=True)
        if not code or not session.get(Project, project).config.get("allow_external_queries"):
            return PlainTextResponse("未完成 Yila 授权。", 403)
        try:
            _exchange(_account_path(settings, uid), item["client"], grant_type="authorization_code",
                      code=code, code_verifier=item["verifier"], redirect_uri=item["callback"])
        except (httpx.HTTPError, ValueError, KeyError):
            return PlainTextResponse("Yila 授权交换失败，请从工作台重新连接。", 502)
        return "Yila 已授权。可以关闭此页，在当前工作台账号下的所有联网对话中使用。"

    return router


def _payload(result):
    if result.get("isError"):
        raise ValueError("tool_error")
    if result.get("structuredContent"):
        return result["structuredContent"]
    for block in result.get("content", []):
        if block.get("type") == "text":
            try:
                return json.loads(block["text"])
            except json.JSONDecodeError:
                continue
    raise ValueError("unstructured_tool_result")


def _paper(item):
    doi = re.sub(r"^(?:https?://(?:dx\.)?doi.org/|doi:\s*)", "", item.get("doi") or item.get("DOI") or "", flags=re.I)
    url = ("https://doi.org/" + doi) if doi else item.get("url") or item.get("URL")
    year = item.get("year") or str(item.get("publication_date") or "")[:4]
    if not year and item.get("issued"):
        year = item["issued"]["date-parts"][0][0]
    names = [a if isinstance(a, str) else a.get("name") or " ".join(
        [a.get("given", ""), a.get("family", "")]).strip() for a in item.get("authors") or item.get("author") or []]
    return DocumentInput(title=item["title"], url=url, external_id="yila:" + (doi or url or ""),
        version="yila:metadata", doi=doi or None, authors=names[:200], full_text_url=item.get("pdf_url"),
        published_on=item.get("publication_date") if len(str(item.get("publication_date"))) == 10 else None,
        text=item.get("abstract") or item["title"], text_kind="abstract" if item.get("abstract") else "manual_excerpt",
        license_note="Yila MCP metadata; full-text rights not established",
        provenance={"source": "yila", "year": int(year) if year else None, "venue": item.get("venue") or item.get("journal"),
                    "citation_key": item.get("key"), "provider": item.get("source"),
                    "quality_labels": item.get("quality_labels"), "citation_count": item.get("citation_count"),
                    "abstract_status": item.get("abstract_status"),
                    "publication_type": item.get("publication_type"), "metadata_only": not item.get("abstract")})


class Yila:
    """One Streamable HTTP session per survey. Never accept a tool name or endpoint from the model."""

    def __init__(self, path, *, conversation_key=None, transport=None):
        self.path, self.transport = path, transport
        self.conversation_key = conversation_key
        self.headers = {"Accept": "application/json, text/event-stream"}
        self.seq = 0
        self.project = None
        self.tools = {}

    def _rpc(self, method, params):
        self.seq += 1
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if method != "notifications/initialized":
            message["id"] = self.seq
        with httpx.Client(timeout=45, transport=self.transport, headers=self.headers) as client:
            with client.stream("POST", MCP, json=message) as r:
                r.raise_for_status()
                if "mcp-session-id" in r.headers:
                    self.headers["Mcp-Session-Id"] = r.headers["mcp-session-id"]
                if "id" not in message:
                    return
                if r.headers.get("content-type", "").startswith("text/event-stream"):
                    data = []
                    for line in r.iter_lines():
                        if line.startswith("data:"):
                            data.append(line[5:].lstrip())
                        if not line and data:
                            event = json.loads("\n".join(data))
                            if event.get("id") == self.seq:
                                return event["result"]
                            data = []
                else:
                    body = json.loads(r.read())
                    if body.get("id") == self.seq:
                        return body["result"]
        raise ValueError("mcp_missing_result")

    def initialize(self):
        token = json.loads(self.path.read_text(encoding="utf8"))
        if token["expires"] <= time.time()+60:
            if not token.get("refresh_token"):
                raise ValueError("authorization_expired")
            token = _exchange(self.path, token["client_id"], grant_type="refresh_token",
                              refresh_token=token["refresh_token"])
        self.headers["Authorization"] = "Bearer " + token["access_token"]
        hello = self._rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                         "clientInfo": {"name": "research-ledger", "version": "0.1"}})
        self.headers["Mcp-Protocol-Version"] = hello["protocolVersion"]
        self._rpc("notifications/initialized", {})
        self.tools = {tool["name"]: tool["inputSchema"] for tool in self._rpc("tools/list", {})["tools"]}
        if "yila_search_papers" not in self.tools:
            raise ValueError("missing_search_tool")
        props = self.tools["yila_search_papers"]["properties"]
        if not {"topic", "queries", "sources", "idempotency_key", "max_credits"} <= props.keys():
            raise ValueError("unsupported_tool_schema")
        if "OpenAlex only" not in props["sources"].get("enum", []):
            raise ValueError("unsupported_tool_schema")

    def _call(self, name, values):
        schema = self.tools[name]
        args = {key: values[key] for key in schema["properties"] if key in values}
        if set(schema.get("required", [])) - args.keys():
            raise ValueError("unsupported_tool_schema")
        return _payload(self._rpc("tools/call", {"name": name, "arguments": args}))

    def search(self, query, protocol, key, *, pool=False):
        details = {"tool": "yila_search_papers", "request_sent": False, "date_semantics": "发表日或发表年份"}
        if not self.path.is_file():
            return SearchResult("not_configured", details=details)
        if not 2 <= len(query.strip()) <= 500:
            return SearchResult("invalid_query", details=details)
        try:
            if not self.tools:
                self.initialize()
            if "yila_open_project" in self.tools and not self.project:
                opened = self._call("yila_open_project", {"conversation_key": self.conversation_key or key,
                                                         "title": query[:120]})
                self.project = opened["project_id"]
            # The official single-source tool requires a credit ceiling and an exact string enum.
            # Yila collects 60 by default. Return that pool in the same billed call for a survey.
            limit = 60 if pool else protocol.max_results_per_query
            offset = (protocol.page - 1) * limit
            pageable = {"offset", "limit"} <= self.tools["yila_search_papers"]["properties"].keys()
            if offset and not pageable:
                return SearchResult("unsupported_tool_schema", details=details)
            values = dict(topic=query[:300], queries=[query], sources="OpenAlex only", max_credits=30,
                          idempotency_key=str(uuid5(NAMESPACE_URL, f"{key}:{offset}:{limit}")) if offset else key,
                          offset=offset, limit=limit,
                          year_from=protocol.date_from.year, year_to=protocol.date_to.year)
            if self.project:
                values["project_id"] = self.project
            details["request_sent"] = True
            result = self._call("yila_search_papers", values)
            papers = result.get("papers")
            if not isinstance(papers, list):
                raise ValueError("unstructured_tool_result")
            docs, unknown, parsed = [], 0, 0
            for item in papers[:limit]:
                try:
                    doc = _paper(item)
                except (TypeError, ValueError, KeyError, IndexError, AttributeError):
                    continue
                parsed += 1
                year = doc.provenance.get("year")
                if doc.published_on:
                    if not protocol.date_from <= doc.published_on <= protocol.date_to:
                        continue
                elif not year:
                    unknown += 1
                    continue
                elif not protocol.date_from.year <= year <= protocol.date_to.year:
                    continue
                docs.append(doc)
            total = result.get("total")
            more = total is not None and total > offset + min(len(papers), limit)
            details.update(returned=len(papers), parsed=parsed, unknown_date_count=unknown, total_available=total,
                credits_charged=result.get("credits_charged"), replay=bool(result.get("replay")),
                delivered_sources=result.get("delivered_sources", []),
                missing_abstract_count=sum(d.provenance["metadata_only"] for d in docs),
                source_incomplete=parsed < min(len(papers), limit),
                offset=offset, next_offset=offset + limit if pageable and more and len(papers) >= limit else None,
                truncated=more, pagination_unknown=total is None)
            return SearchResult("succeeded" if parsed or not papers else "invalid_response", docs, details)
        except httpx.HTTPStatusError as exc:
            details["http_status"] = exc.response.status_code
            return SearchResult({401: "authorization_expired", 403: "not_authorized", 429: "rate_limited"}
                                .get(exc.response.status_code, "http_error"), details=details)
        except httpx.HTTPError:
            return SearchResult("network_error", details=details)
        except (ValueError, OSError, KeyError, IndexError, TypeError, AttributeError) as exc:
            if str(exc) == "unsupported_tool_schema":
                details["request_sent"] = False
            code = str(exc) if str(exc) in {"authorization_expired", "tool_error", "missing_search_tool",
                                           "unsupported_tool_schema", "unstructured_tool_result"} else "invalid_response"
            return SearchResult(code, details=details)
