"""Static HTML text and heading locations from the same normalized source stream."""

from bisect import bisect_left, bisect_right
from html.parser import HTMLParser

VOID = {
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
}
BLOCKED = {
    "head",
    "script",
    "style",
    "nav",
    "footer",
    "noscript",
    "form",
    "button",
    "select",
    "textarea",
    "dialog",
    "aside",
    "template",
}
BLOCKS = {"p", "div", "br", "li", "tr", "section", "article", "blockquote", "pre"}
HEADINGS = {f"h{i}" for i in range(1, 7)}


class PageText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.stack, self.headings = [], [], []
        self.emitted_length = 0

    def append(self, value):
        self.parts.append(value)
        self.emitted_length += len(value)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        blocked = (
            bool(self.stack and self.stack[-1][1])
            or tag in BLOCKED
            or "hidden" in attrs
            or "inert" in attrs
            or (attrs.get("aria-hidden") or "").lower() == "true"
            or attrs.get("role") in {"navigation", "dialog"}
        )
        if not blocked and tag in BLOCKS | HEADINGS:
            self.append("\n")
        heading = (
            {"level": int(tag[1]), "raw_start": self.emitted_length}
            if not blocked and tag in HEADINGS
            else None
        )
        if tag not in VOID:
            self.stack.append((tag, blocked, heading))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] != tag:
                continue
            _, blocked, heading = self.stack[i]
            # Unclosed nested headings are not promoted into confirmed navigation.
            if heading:
                self.headings.append({**heading, "raw_end": self.emitted_length})
            del self.stack[i:]
            if not blocked and tag in BLOCKS | HEADINGS:
                self.append("\n")
            break

    def handle_data(self, data):
        if not self.stack or not self.stack[-1][1]:
            self.append(data)

    def normalized(self, max_text, limit=200):
        lines, raw_starts, raw_ends, positions = [], [], [], []
        raw_offset, text_offset = 0, 0
        for line in "".join(self.parts).splitlines(keepends=True):
            value = line.strip()
            if value:
                raw_start = raw_offset + len(line) - len(line.lstrip())
                raw_starts.append(raw_start)
                raw_ends.append(raw_start + len(value))
                positions.append((text_offset, text_offset + len(value)))
                lines.append(value)
                text_offset += len(value) + 1
            raw_offset += len(line)
        text = "\n".join(lines)
        entries, omitted = [], 0
        for heading in sorted(self.headings, key=lambda h: h["raw_start"]):
            first = bisect_left(raw_starts, heading["raw_start"])
            last = bisect_right(raw_ends, heading["raw_end"]) - 1
            if first > last:
                continue
            start, end = positions[first][0], positions[last][1]
            if end > max_text or len(entries) >= limit:
                omitted += 1
                continue
            title = text[start:end]
            entries.append(
                {
                    "title": title[:500],
                    "heading_text": title,
                    "level": heading["level"],
                    "start": start,
                    "end": end,
                    "location": "heading",
                }
            )
        navigation = {
            "method": "html_heading_elements",
            "entries": entries,
            "truncated": bool(omitted),
            "omitted_headings": omitted,
            "status": "partial" if omitted else "available" if entries else "unavailable",
        }
        return text, navigation
