"""Bind proposed dataset addresses to supplied text, not to assumed availability."""

import re
from urllib.parse import urlsplit

from .db import digest

ADDRESS = re.compile(r"https?://[^\s<>\"'`]+")
PROTOCOL = "dataset-source-catalog-1"


def usable_address(url):
    if not isinstance(url, str) or not url or len(url) > 1000:
        return False
    if any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in url):
        return False
    try:
        parsed = urlsplit(url)
        _ = parsed.port
        return parsed.scheme in {"https", "http"} and bool(parsed.hostname) and not parsed.username
    except ValueError:
        return False


def address_text(value):
    value = value.rstrip(".,;:，。；：！!？?")
    for left, right in [("(", ")"), ("[", "]"), ("{", "}"), ("（", "）"), ("【", "】")]:
        while value.endswith(right) and value.count(right) > value.count(left):
            value = value[:-1]
    return value


def text_addresses(text):
    for match in ADDRESS.finditer(text):
        value = address_text(match.group())
        if usable_address(value):
            yield value, match.start(), match.start() + len(value)


def reference_catalog(documents, windows, brief, limit=80):
    """Use only metadata and text actually supplied to the synthesis model.

    Exact address text is an attribution record, not a resolved link, a dataset
    identity judgment, a license check, or confirmation that a download works.
    Metadata and submitted addresses precede in-text links when the catalog fills.
    """
    records = []
    excluded = []
    for doc in documents.values():
        url = doc.content.get("url", "")
        if usable_address(url):
            records.append(
                dict(
                    url=url,
                    document_id=doc.id,
                    parse_hash=doc.parse_hash,
                    origin="metadata",
                    document_kind=doc.content["kind"],
                    title=doc.content["title"],
                )
            )
    for doc in documents.values():
        for window in windows.get(doc.id, []):
            for url, start, end in text_addresses(window["text"]):
                record = dict(
                    url=url,
                    document_id=doc.id,
                    parse_hash=doc.parse_hash,
                    origin="source_text",
                    document_kind=doc.content["kind"],
                    title=doc.content["title"],
                    start=window["start"] + start,
                    end=window["start"] + end,
                    quote=url,
                )
                # Read beyond the window only to detect a cut token. Never add the
                # unseen remainder to the model's catalog or repair it by guessing.
                whole = ADDRESS.match(doc.text, record["start"])
                if whole and len(address_text(whole.group())) > len(url):
                    excluded.append({**record, "reason": "reading_window_cuts_address"})
                    continue
                records.append(record)

    def supplied_strings(value, field="request"):
        if isinstance(value, str):
            yield field, value
        elif isinstance(value, dict):
            for key, item in value.items():
                yield from supplied_strings(item, f"{field}.{key}")
        elif isinstance(value, list):
            for index, item in enumerate(value):
                yield from supplied_strings(item, f"{field}[{index}]")

    for field, value in supplied_strings(brief):
        for url, start, end in text_addresses(value):
            records.append(
                dict(
                    url=url,
                    origin="provided_brief",
                    field=field,
                    brief_hash=digest(brief),
                    start=start,
                    end=end,
                    quote=url,
                )
            )
    priority = {"metadata": 0, "provided_brief": 1, "source_text": 2}
    records.sort(key=lambda record: priority[record["origin"]])
    unique = {}
    for record in records:
        unique.setdefault(record["url"], record)
    return dict(
        protocol=PROTOCOL,
        limit=limit,
        entries=list(unique.values())[:limit],
        available_addresses=len(unique),
        truncated=len(unique) > limit,
        excluded=excluded[:limit],
        excluded_count=len(excluded),
        exclusions_truncated=len(excluded) > limit,
        source_scope="Supplied metadata, selected text windows and recorded request only",
        availability_verified=False,
    )


def validate_dataset_references(plan, catalog):
    if plan is None:
        return
    allowed = {entry["url"] for entry in catalog["entries"]}
    for index, dataset in enumerate(plan.datasets):
        if dataset.source_url and dataset.source_url not in allowed:
            raise ValueError(f"dataset_source_url_not_in_catalog: datasets[{index}]")


def reference_check(plan, catalog):
    validate_dataset_references(plan, catalog)
    by_url = {record["url"]: record for record in catalog["entries"]}
    return dict(
        protocol=PROTOCOL,
        plan_hash=digest(plan.model_dump(mode="json")),
        availability_verified=False,
        entries=[
            dict(
                dataset_index=i,
                name=dataset.name,
                source_url=dataset.source_url,
                status="address_recorded" if dataset.source_url else "missing",
                basis=by_url.get(dataset.source_url),
            )
            for i, dataset in enumerate(plan.datasets)
        ],
    )
