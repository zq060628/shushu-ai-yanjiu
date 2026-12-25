"""Typeset the existing report Markdown, with searchable text and vector figures."""

import os
import re
from functools import lru_cache
from html import escape
from io import BytesIO
from pathlib import Path

from markdown_it import MarkdownIt
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Flowable, LongTable, Paragraph, SimpleDocTemplate, TableStyle

from .dataset_sources import usable_address
from .idea_report import markdown


INK = "#173747"
TEAL = "#006E70"
MUTED = "#4E6573"
MINT = "#E6F4F1"
PALE = "#EFF4F8"
RULE = "#CCDBE1"
MARGIN = 46
WIDTH = A4[0] - 2 * MARGIN


@lru_cache(maxsize=1)
def _fonts():
    windows = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    linux = Path("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc")
    if (windows / "msyh.ttc").is_file():
        normal, bold = windows / "msyh.ttc", windows / "msyhbd.ttc"
    elif linux.is_file():
        normal = bold = linux
    else:
        pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
        return "STSong-Light", "STSong-Light"
    pdfmetrics.registerFont(TTFont("LedgerText", str(normal)))
    pdfmetrics.registerFont(TTFont("LedgerBold", str(bold)))
    pdfmetrics.registerFontFamily("LedgerText", normal="LedgerText", bold="LedgerBold")
    return "LedgerText", "LedgerBold"


def _style(name, size, leading, color=INK, bold=False, **kwargs):
    return ParagraphStyle(name, fontName=_fonts()[bold], fontSize=size, leading=leading,
                          textColor=colors.HexColor(color), wordWrap="CJK", **kwargs)


def _clean(value):
    return escape(re.sub(r"[\x00-\x08\x0b-\x0c\x0e-\x1f]", "", str(value)), quote=False)


class _Figure(Flowable):
    """One route, one dated work or one complete experiment per unbroken block."""

    def __init__(self, kind, rows):
        super().__init__()
        self.kind = kind
        self.width = WIDTH
        self.spaceAfter = 7
        self.boxes = []
        self.edges = []
        self.height = 0
        if kind == "routes":
            band = list(zip(("任务", "方法", "结果"), rows[0]))
            self._row(band, 19)
            self.edges = [(0, 1), (1, 2)]
        elif kind == "timeline":
            year, title = rows[0]
            self.year = year
            self.title = Paragraph(_clean(title), _style("dated", 9, 14))
            self.height = self.title.wrap(WIDTH - 88, 0)[1] + 14
        else:
            self._row(rows[:1])
            self._row(rows[1:3])
            self._row(rows[3:4])
            self._row(rows[4:])
            self.edges = [(0, 1), (0, 2), (1, 3), (2, 3), (3, 4), (3, 5)]

    def _row(self, items, gap=14):
        width = (WIDTH + gap) / len(items) - gap
        paragraphs = [Paragraph(_clean(text), _style("node", 9, 13.5)) for _, text in items]
        height = max(p.wrap(width - 22, 0)[1] for p in paragraphs) + 37
        if self.height:
            self.height += 20
        for i, ((label, _), p) in enumerate(zip(items, paragraphs, strict=True)):
            self.boxes.append((i * (width + gap), self.height, width, height, label, p))
        self.height += height

    def draw(self):
        c = self.canv
        normal, bold = _fonts()
        if self.kind == "timeline":
            c.setLineWidth(1)
            c.setStrokeColor(colors.HexColor("#84BBB4"))
            c.line(58, -4, 58, self.height + 4)
            c.setFillColor(colors.HexColor(TEAL))
            c.circle(58, self.height - 15, 4, fill=1, stroke=0)
            c.setFont(bold, 11)
            c.drawString(10, self.height - 19, self.year)
            self.title.drawOn(c, 78, 7)
            return
        for x, top, width, height, label, p in self.boxes:
            y = self.height - top
            fill = {"方法": MINT, "干预": MINT, "预测": MINT, "证伪": "#FCF0E5"}.get(label, PALE)
            c.setFillColor(colors.HexColor(fill))
            c.roundRect(x, y - height, width, height, 4, stroke=0, fill=1)
            c.setFillColor(colors.HexColor("#924418" if label == "证伪" else TEAL))
            c.setFont(bold, 9)
            c.drawString(x + 11, y - 16, label)
            p.drawOn(c, x + 11, y - 23 - p.height)
        c.setStrokeColor(colors.HexColor(TEAL))
        c.setLineWidth(1)
        for left, right in self.edges:
            x, t, w, h, *_ = self.boxes[left]
            u, v, a, b, *_ = self.boxes[right]
            if self.kind == "routes":
                y = self.height - t - h / 2
                c.line(x + w + 3, y, u - 4, y)
                c.lines([(u - 8, y + 3, u - 4, y), (u - 8, y - 3, u - 4, y)])
            else:
                x, y = x + w / 2, self.height - t - h
                u, v = u + a / 2, self.height - v + 2
                mid = (y + v) / 2
                c.lines([(x, y, x, mid), (x, mid, u, mid), (u, mid, u, v),
                         (u - 3, v + 4, u, v), (u + 3, v + 4, u, v)])


class _Document(SimpleDocTemplate):
    def afterFlowable(self, item):
        if isinstance(item, Paragraph) and item.style.name == "h2":
            title = item.getPlainText()
            key = "section" + title[:2]
            self.canv.bookmarkPage(key)
            self.canv.addOutlineEntry(title, key)


def _table(rows):
    weights = [12, 28, 12, 32, 16] if len(rows[0]) == 5 else [19, 14, 15, 17, 19, 16]
    style = TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor(INK)),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor(PALE)]),
        ("LINEBELOW", (0, 1), (-1, -1), .45, colors.HexColor(RULE)),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("TOPPADDING", (0, 0), (-1, -1), 7), ("BOTTOMPADDING", (0, 0), (-1, -1), 7),
    ])
    return LongTable(rows, colWidths=[WIDTH * w / 100 for w in weights],
                     style=style, repeatRows=1, splitInRow=1, spaceAfter=9)


def pdf(report):
    normal, bold = _fonts()
    out = BytesIO()
    meta = report.metadata
    doc = _Document(out, pagesize=A4, leftMargin=MARGIN-6, rightMargin=MARGIN-6, topMargin=47, bottomMargin=46,
                    title="科研空白分析与研究提案报告", author="鼠鼠爱研究", subject=meta["snapshot_id"])

    def page(c, doc):
        c.setFillColor(colors.HexColor(TEAL))
        c.setFont(bold, 9)
        c.drawString(MARGIN, A4[1]-32, "鼠鼠爱研究   /   研究报告")
        c.setFillColor(colors.HexColor(MUTED))
        c.setFont(normal, 8)
        c.drawRightString(A4[0]-MARGIN, A4[1]-32, meta["generated_at"][:10])
        c.setStrokeColor(colors.HexColor(RULE))
        c.line(MARGIN, A4[1]-41, A4[0]-MARGIN, A4[1]-41)
        c.line(MARGIN, 40, A4[0]-MARGIN, 40)
        c.drawString(MARGIN, 24, "数据版本   " + meta["snapshot_id"][:12])
        c.drawRightString(A4[0]-MARGIN, 24, f"第 {doc.page} 页")

    styles = {
        "h1": _style("h1", 22, 33, bold=True, spaceAfter=9, keepWithNext=True),
        "h2": _style("h2", 15, 23, TEAL, True, spaceBefore=15, spaceAfter=8, keepWithNext=True),
        "h3": _style("h3", 11, 18, bold=True, spaceBefore=10, spaceAfter=5, keepWithNext=True),
        "p": _style("body", 10, 17, spaceAfter=5),
        "li": _style("list", 9.5, 16, leftIndent=13, firstLineIndent=-12, spaceAfter=3),
        "quote": _style("quote", 9, 15, MUTED, leftIndent=12, rightIndent=6, backColor=colors.HexColor(PALE),
                        borderPadding=6, spaceBefore=5, spaceAfter=12),
        "th": _style("th", 8.7, 13, "#FFFFFF", True),
        "td": _style("td", 8.5, 13),
        "note": _style("note", 8.5, 14, MUTED, spaceAfter=8),
    }

    def inline(token):
        runs = []
        linked = False
        for child in token.children:
            if child.type in ("strong_open", "strong_close"):
                runs.append("<b>" if child.type == "strong_open" else "</b>")
            elif child.type in ("softbreak", "hardbreak"):
                runs.append("<br/>")
            elif child.type == "link_open" and usable_address(child.attrGet("href")):
                linked = True
                runs.append(f'<link href="{escape(child.attrGet("href"))}" color="{TEAL}"><u>')
            elif child.type == "link_close" and linked:
                linked = False
                runs.append("</u></link>")
            else:
                runs.append(_clean(child.content))
        return "".join(runs)

    story = []
    figures = iter(report.figures)
    tokens = MarkdownIt("commonmark", {"html": False}).enable("table").parse(markdown(report))
    kind, in_list, in_quote = "p", False, False
    for token in tokens:
        if token.type == "table_open":
            rows = []
        elif token.type == "tr_open":
            rows.append([])
        elif token.type == "table_close":
            story.append(_table(rows))
        elif token.type == "list_item_open":
            in_list = True
        elif token.type == "list_item_close":
            in_list = False
        elif token.type in ("blockquote_open", "blockquote_close"):
            in_quote = token.type == "blockquote_open"
        elif token.type in ("heading_open", "th_open", "td_open"):
            kind = token.tag
        elif token.type == "paragraph_open":
            kind = "quote" if in_quote else "li" if in_list else "p"
        elif token.type == "inline":
            text = inline(token)
            if kind in ("th", "td"):
                rows[-1].append(Paragraph(text, styles[kind]))
                continue
            if text.startswith("生成时间 "):
                kind = "note"
            if kind == "li":
                text = f'<font color="{TEAL}">•</font>   ' + text
            p = Paragraph(text, styles[kind])
            if re.match(r"^<b>E\d+</b>", text) or any(text == f["caption"] for f in report.figures):
                p.keepWithNext = True
            story.append(p)
        elif token.type == "fence" and token.info == "mermaid":
            figure = next(figures)
            items = figure["rows"]
            if figure["kind"] == "method":
                story.append(_Figure("method", items))
            else:
                story.extend(_Figure(figure["kind"], [row]) for row in items)
    doc.build(story, onFirstPage=page, onLaterPages=page)
    return out.getvalue()
