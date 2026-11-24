"""Navigation from PDF bookmarks; never infer section coverage or scientific claims."""

import re

from pypdf.errors import PyPdfError

PARSE_ERRORS = (PyPdfError, ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError)


def heading_key(value):
    value = re.sub(r"\s+", " ", value).strip().casefold()
    return re.sub(r"^\d+(?:\.\d+)*\.?\s+", "", value)


def pdf_sections(reader, text, segments, limit=200):
    result = {"method": "pdf_bookmarks", "entries": [], "truncated": False, "status": "unavailable"}
    try:
        outline = reader.outline
    except PARSE_ERRORS:
        result["status"] = "read_failed"
        return result
    pages = {s["page"]: s for s in segments}
    visited = set()

    def walk(items, depth=0):
        if depth > 16 or id(items) in visited:
            result["truncated"] = True
            return
        visited.add(id(items))
        for item in items:
            if len(result["entries"]) >= limit:
                result["truncated"] = True
                return
            if isinstance(item, list):
                walk(item, depth + 1)
                continue
            try:
                title = str(item.title).strip()[:500]
                destination = reader.get_destination_page_number(item)
            except PARSE_ERRORS:
                title, destination = str(getattr(item, "title", "无法读取的目录项"))[:500], None
            if not title:
                continue
            page = (
                destination + 1
                if isinstance(destination, int) and 0 <= destination < len(reader.pages)
                else None
            )
            entry = {"title": title, "level": depth + 1, "page": page, "location": "unavailable"}
            segment = pages.get(page)
            if page is not None:
                entry["location"] = "page_only"
            if segment and segment["end"] > segment["start"]:
                offset, matches = segment["start"], []
                for line in text[segment["start"] : segment["end"]].splitlines(keepends=True):
                    heading = line.strip()
                    if heading and heading_key(heading) == heading_key(title):
                        start = offset + len(line) - len(line.lstrip())
                        matches.append((start, start + len(heading), heading))
                    offset += len(line)
                if len(matches) == 1:
                    start, end, heading = matches[0]
                    entry.update(location="heading", start=start, end=end, heading_text=heading)
            result["entries"].append(entry)

    try:
        walk(outline)
    except PARSE_ERRORS:
        result["status"] = "partial"
        return result
    if result["entries"]:
        result["status"] = "partial" if result["truncated"] else "available"
    return result
