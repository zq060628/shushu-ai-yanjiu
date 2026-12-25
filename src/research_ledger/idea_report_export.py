"""In-memory downloads from one validated workspace report. No model, network or document reads."""

import csv
import hashlib
import json
import re
from io import BytesIO, StringIO
from math import ceil
from unicodedata import east_asian_width
from urllib.parse import quote

from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from . import idea_report as reports
from .dataset_sources import usable_address
from .handoff import zip_files
from .idea_retrieval import FIELDS
from .idea_scoop import AXES
from .idea_verification import CONTRIBUTION_LABELS


FILES = {
    "pdf": ("Research_Report.pdf", "application/pdf"),
    "md": ("Research_Report.md", "text/markdown"),
    "xlsx": ("Literature_Matrix.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    "json": ("Research_Gaps.json", "application/json"),
    "bib": ("References.bib", "application/x-bibtex; charset=utf-8"),
    "csv": ("Evidence.csv", "text/csv; charset=utf-8"),
    "zip": ("Research_Package.zip", "application/zip"),
}


def _claim_links(report):
    """One row per assertion and supporting span, including counterevidence."""
    for row in report.literature_matrix:
        for key, refs in row["refs"].items():
            yield "", "文献矩阵", FIELDS[key], row["fields"][key], refs
        if row.get("table"):
            cell = row["table"]
            yield "", "原表", cell["table"], f"{cell['row']} / {cell['column']} = {cell['value']}{cell['unit']}", cell["refs"]
    for part in report.landscape:
        yield "", "研究现状", part["heading"], part["text"], part["refs"]
    for d in report.gaps:
        if d.analysis:
            yield d.id, "空白依据", d.gap_label, d.analysis["known"], d.analysis["refs"]
        if d.review:
            for sentence in d.review["sentences"]:
                yield d.id, "正式综述", sentence["id"], sentence["text"], sentence["refs"]
    for check in report.novelty_checks:
        direction = check["direction"]
        for rec in check["comparisons"]:
            for group, labels in (("facets", reports.FACETS), ("overlap", AXES)):
                for key, part in rec[group].items():
                    verdict = reports.VERDICTS[part["verdict"]]
                    yield direction, rec["claim_id"], labels[key] + " / " + verdict, part["reasoning"], part["evidence_ids"]
            if rec["boundary"]:
                yield direction, rec["claim_id"], "研究边界", rec["boundary"]["difference"], rec["boundary"]["evidence_ids"]
        for c in check["contributions"]:
            for paper in c["papers"]:
                yield direction, c["claim_id"], CONTRIBUTION_LABELS[paper["verdict"]], (
                    c["statement"] + " " + paper["reasoning"]), paper["evidence_ids"]
        minimum = check["minimum_claim"]
        if minimum:
            yield direction, minimum["claim_id"], "保留范围", minimum["statement"], minimum["evidence_ids"]
    for p in report.proposals:
        yield p["direction"], p["hypothesis_id"], "提案动机", p["motivation"], p.get("refs", [])
    for item in report.rejected_directions:
        yield item["direction"], "否决依据", "已有覆盖", item["reason"], item["refs"]


def evidence_csv(report):
    stream = StringIO(newline="")
    writer = csv.writer(stream)
    writer.writerow(["方向", "主张编号或来源", "核对项", "主张或判断", "证据编号", "文献编号", "论文", "版本",
                     "页码", "起始字符（含）", "结束字符（不含）", "原文", "DOI", "链接", "文档ID", "解析哈希", "报告版本"])

    def write(direction, claim, label, statement, eid):
        e = report.evidence[eid]
        book = report.references[e["source_id"]]
        row = [direction, claim, label, statement, eid, book["number"], book["title"], book["version"],
               ",".join(map(str, e["pages"])), e["start"], e["end"], e["quote"], book["doi"], book["url"],
               e["source_id"], e["parse_hash"], report.metadata["snapshot_id"]]
        # CSV has no text cell type. Keep leading operators inert when opened in Excel.
        writer.writerow(["'" + v if isinstance(v, str) and v.lstrip().startswith(("=", "+", "-", "@"))
                         else v for v in row])

    used = set()
    for direction, claim, label, statement, refs in _claim_links(report):
        for eid in dict.fromkeys(refs):
            if eid in report.evidence:
                write(direction, claim, label, statement, eid)
                used.add(eid)
    for eid in report.evidence:
        if eid not in used:
            write("", "备查", "未用于正文判断", "", eid)
    return stream.getvalue().encode("utf-8-sig")


def bibtex(report):
    def tex(value):
        symbols = {"\\": r"\textbackslash{}", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}"}
        return "".join(symbols.get(c, "\\" + c if c in "{}$%&#_" else c) for c in " ".join(str(value).split()))

    entries = []
    for doc_id, book in report.references.items():
        venue, year = book.get("venue"), book.get("year")
        kind = "misc"
        fields = {"title": "{" + tex(book["title"]) + "}"}
        authors = [tex(a) for a in book.get("authors") or [] if a.strip()]
        if authors:
            fields["author"] = " and ".join(authors)
        else:
            fields["key"] = tex(book["title"])
        if year:
            fields["year"] = str(year)
        if venue:
            conference = book.get("publication_type") in {"conference-paper", "conference-abstract", "proceedings-article"}
            if authors and year and book.get("publication_type") != "preprint":
                kind = "inproceedings" if conference else "article"
            fields[{"misc": "howpublished", "article": "journal", "inproceedings": "booktitle"}[kind]] = tex(venue)
        if book.get("arxiv_id"):
            fields.update(eprint=tex(book["arxiv_id"]), archivePrefix="arXiv")
        for field in ("doi", "url"):
            if book.get(field):
                fields[field] = quote(book[field], safe=":/%#&?=+@,;_-().")
        key = "ref" + str(book["number"]) + "_" + re.sub("[^a-zA-Z0-9]", "", doc_id)[:10]
        entries.append("@" + kind + "{" + key + ",\n" + ",\n".join(
            f"  {field} = {{{value}}}" for field, value in fields.items()) + "\n}")
    return (("\n\n".join(entries) or "% 当前报告没有可核验的参考文献。") + "\n").encode("utf-8")


def literature_xlsx(report):
    workbook = Workbook()
    workbook.properties.title = "核心文献对比矩阵"
    workbook.properties.identifier = report.metadata["snapshot_id"]
    def append(sheet, values):
        sheet.append([ILLEGAL_CHARACTERS_RE.sub(" ", v) if isinstance(v, str) else v for v in values])

    matrix = workbook.active
    matrix.title = "文献矩阵"
    matrix.append(["编号", "论文", "年份", *FIELDS.values(), "技术路线", "已核原表", "证据编号", "原文位置", "版本", "DOI", "论文链接"])
    for row in report.literature_matrix:
        book = report.references[row["document_id"]]
        table = row.get("table")
        measurement = (f"{table['table']} / {table['row']} / {table['column']} = {table['value']}{table['unit']}"
                       if table else None)
        ids = list(dict.fromkeys(e for group in [*row["refs"].values(), (table or {}).get("refs", [])] for e in group))
        locations = []
        for eid in ids:
            evidence = report.evidence[eid]
            pages = "第 " + "、".join(map(str, evidence["pages"])) + " 页 " if evidence["pages"] else ""
            locations.append(f"{eid} {pages}[{evidence['start']}, {evidence['end']})")
        append(matrix, [book["number"], book["title"], book["year"],
                       *(row["fields"][k] + reports._marks(row["refs"].get(k)) for k in FIELDS),
                       "、".join(row.get("themes", [])), measurement, ", ".join(ids), "\n".join(locations),
                       row["version"], book["doi"], book["url"]])
    proof = workbook.create_sheet("原文证据")
    proof.append(["证据编号", "文献编号", "论文", "原文", "页码", "起始字符（含）", "结束字符（不含）", "版本", "论文链接"])
    for eid, e in report.evidence.items():
        book = report.references[e["source_id"]]
        append(proof, [eid, book["number"], book["title"], e["quote"], ", ".join(map(str, e["pages"])),
                      e["start"], e["end"], e["version"], book["url"]])

    for sheet, widths in [(matrix, [9, 38, 10, 24, 30, 34, 40, 31, 26, 32, 20, 32, 18, 30, 42]),
                          (proof, [13, 13, 38, 76, 12, 18, 18, 18, 42])]:
        sheet.freeze_panes = "C2"
        sheet.auto_filter.ref = sheet.dimensions
        sheet.print_title_rows = "1:1"
        for col, width in enumerate(widths, 1):
            sheet.column_dimensions[get_column_letter(col)].width = width
        for i, row in enumerate(sheet.rows, 1):
            lines = 1
            for cell, width in zip(row, widths, strict=True):
                if isinstance(cell.value, str):
                    cell.data_type = "s"
                    lines = max(lines, sum(max(1, ceil(sum(2 if east_asian_width(c) in "WFA" else 1 for c in line)
                                                     / (width - 3))) for line in cell.value.splitlines()))
                url = i > 1 and cell.column == len(widths) and usable_address(cell.value)
                if url:
                    cell.hyperlink = cell.value
                cell.font = Font(name="Microsoft YaHei", size=10, bold=i == 1, underline="single" if url else None,
                                 color="FFFFFF" if i == 1 else "006E71" if url else "203A4B")
                cell.fill = PatternFill("solid", fgColor="153C4E" if i == 1 else "EEF6F6" if i % 2 else "FFFFFF")
                cell.alignment = Alignment(horizontal="center" if i == 1 else "right" if cell.data_type == "n" else "left",
                                           vertical="center" if i == 1 else "top", wrap_text=True)
            sheet.row_dimensions[i].height = 32 if i == 1 else min(408, max(32, 17 * lines + 10))
    out = BytesIO()
    workbook.save(out)
    return out.getvalue()


def export(report, fmt):
    if fmt == "json":
        return (report.model_dump_json(indent=2) + "\n").encode("utf-8")
    if fmt == "md":
        return reports.markdown(report).encode("utf-8")
    if fmt == "csv":
        return evidence_csv(report)
    if fmt == "bib":
        return bibtex(report)
    if fmt == "xlsx":
        return literature_xlsx(report)
    if fmt == "pdf":
        from .idea_report_pdf import pdf
        return pdf(report)
    if fmt != "zip":
        raise ValueError("unknown_report_format")
    files = {name: export(report, key) for key, (name, _) in FILES.items() if key != "zip"}
    manifest = {"snapshot_id": report.metadata["snapshot_id"], "generated_at": report.metadata["generated_at"],
                "files": {name: {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
                          for name, raw in files.items()}}
    files["manifest.json"] = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    return zip_files(files)
