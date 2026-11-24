"""Bounded text cues for review, never replacements for scientific judgments.

Only machine comparisons' setting/constraints are scanned. Absence cues come
from the stored reasoning; host-memory cues must match an integrity-checked
source quotation. Current candidate wording is deliberately not substituted
for the claim used by a historical comparison.
"""
import re

from .db import digest
from .policy import verify_quote

VERSION = 'comparison-review-1'
RESOURCE_FACETS = ('setting', 'constraints')
_ABSENCE = re.compile(
    r'未(?:明确)?(?:报告|提及|涉及|设定|设置|观察到|出现|给出|测量|评估|测试|说明)'
    r'|\bnot\s+(?:reported|provided|specified|evaluated|tested|measured|mentioned)\b',
    re.IGNORECASE,
)
_CAUTION = re.compile(
    r'不(?:代表|等于|构成|能|应|把|据|作为)|仅能|只能|保留未知|记为未知'
    r'|\b(?:does\s+not|not\s+evidence|never|unknown)\b',
    re.IGNORECASE,
)
_INDEX = re.compile(
    r'索引[^。；;\n]{0,24}(?:预算|上限|占用|内存)'
    r'|\bindex\b[^.;\n]{0,24}\b(?:budget|limit|memory|footprint)\b',
    re.IGNORECASE,
)
_HOST = re.compile(
    r'\b(?:machine|server|host)\b[^;。；]{0,240}?'
    r'(?P<english>\d+(?:\.\d+)?\s*(?:GiB|GB)\s+(?:of\s+)?RAM)\b'
    r'|(?:机器|主机|服务器)[^。；;]{0,100}?'
    r'(?P<chinese>\d+(?:\.\d+)?\s*(?:GiB|GB)\s*(?:主存|物理内存|RAM))',
    re.IGNORECASE,
)


def _reasoning_cue(text):
    for match in _ABSENCE.finditer(text):
        # A disclaimer that missing mention is not a difference is not a cue.
        left = max(text.rfind(p, 0, match.start()) for p in ('。', '；', ';', '\n')) + 1
        ends = [text.find(p, match.end()) for p in ('。', '；', ';', '\n')]
        right = min((p for p in ends if p >= 0), default=len(text))
        clause = text[left:right]
        if not _CAUTION.search(clause):
            return {'start': match.start(), 'end': match.end(), 'text': match.group()}
    return None


def comparison_review(project_id, candidate_id, comparisons, documents, evidence):
    """Derive local review questions from scoped ORM rows; perform no writes."""
    docs = {d.id: d for d in documents if d.project_id == project_id}
    quotes = {e.id: e for e in evidence if e.project_id == project_id}
    valid_documents = {}
    items, checked, unavailable = [], 0, 0
    for row in comparisons:
        if (row.project_id != project_id or row.candidate_id != candidate_id
                or row.review_status != 'machine_checked'):
            continue
        doc = docs.get(row.document_id)
        if not doc or doc.content.get('kind') not in {'paper', 'technical_report'}:
            unavailable += 1
            continue
        if doc.id not in valid_documents:
            valid_documents[doc.id] = digest(doc.text) == doc.text_hash
        if not valid_documents[doc.id]:
            unavailable += 1
            continue
        for facet in RESOURCE_FACETS:
            value = row.content.get('facets', {}).get(facet, {})
            if value.get('verdict') != 'different':
                continue
            bound = []
            for eid in dict.fromkeys(value.get('evidence_ids', [])):
                ev = quotes.get(eid)
                if (ev and ev.document_id == doc.id and ev.parse_hash == doc.parse_hash
                        and verify_quote(doc.text, ev.start, ev.end, ev.quote)):
                    bound.append(ev)
            if not bound:
                unavailable += 1
                continue
            checked += 1
            reasoning = value.get('reasoning') or ''
            base = {'comparison_id': row.id, 'document_id': doc.id, 'facet': facet}
            if cue := _reasoning_cue(reasoning):
                items.append({**base, 'code': 'unreported_condition',
                    'title': '核对未报告条件',
                    'action': '理由提到未报告的条件。请分别核对明确差异与仍待查证的条件。',
                    'reasoning_match': cue,
                    'evidence_ids': [e.id for e in bound]})
            if not _INDEX.search(reasoning):
                continue
            for ev in bound:
                match = _HOST.search(ev.quote)
                if not match:
                    continue
                group = 'english' if match.group('english') else 'chinese'
                start, end = match.span(group)
                items.append({**base, 'code': 'host_memory_vs_index_budget',
                    'title': '预算对象待核对',
                    'action': '引文列出主机 RAM。请查找索引占用或必需内存的测量，再核对预算条件。',
                    'source_match': {'evidence_id': ev.id, 'parse_hash': ev.parse_hash,
                        'start': ev.start + start, 'end': ev.start + end, 'quote': ev.quote[start:end]},
                    'evidence_ids': [ev.id]})
                break
    return {'version': VERSION, 'scope': 'machine_checked_setting_and_constraints',
        'status': 'review_items_found' if items else 'no_rule_match' if checked else 'not_checked',
        'checked_facets': checked, 'unavailable_count': unavailable, 'items': items,
        'scientific_quality_validated': False}


def comparison_review_markdown(report):
    lines = ['## 资源条件复核线索', '',
             '这是已保存机器理由与引文的文字线索检查；未命中不代表语义通过，原比较和正式判断保持。', '',
             f"- 规则：{report.get('version', VERSION)}；范围：机器比较的场景与约束。",
             f"- 已检查条件：{report.get('checked_facets', 0)}；来源不可用：{report.get('unavailable_count', 0)}。"]
    for item in report.get('items', []):
        lines.extend(['', f"- {item['title']} / 比较 {item['comparison_id']} / {item['facet']}",
                      f"  {item['action']}"])
        if cue := item.get('reasoning_match'):
            lines.append(f"  机器理由字符 [{cue['start']}, {cue['end']})：{cue['text']}")
        if source := item.get('source_match'):
            lines.append(f"  原文证据 {source['evidence_id']} / {source['parse_hash']} "
                         f"/ 字符 [{source['start']}, {source['end']})：{source['quote']}")
    return '\n'.join(lines)
