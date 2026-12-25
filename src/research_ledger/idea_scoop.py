"""ResearchStudio Scoop-Check on frozen, source-bound comparisons (see RESEARCH_PLANNING_LICENSES.txt)."""

import math
from collections import defaultdict
from typing import Annotated, Dict, List, Literal

from pydantic import AliasChoices, Field

from .document_coverage import model_reading_has_gap
from .model import CatalogFacet
from .schemas import StrictModel

AXES = {
    "problem_framing": "科学问题",
    "core_mechanism": "核心机制",
    "key_insight": "关键洞见",
    "application_domain": "应用领域",
}
ROUTES = ("原始问题", "宽领域", "方法特征")
AxisText = Annotated[str, Field(min_length=2, max_length=300)]


class Axes(StrictModel):
    problem_framing: AxisText
    core_mechanism: AxisText
    key_insight: AxisText | None
    application_domain: AxisText


class Finding(CatalogFacet):
    # CatalogFacet enforces a citation for every verdict except unknown.
    verdict: Literal["match", "partial", "different", "unknown"] = Field(
        validation_alias=AliasChoices("overlap_level", "verdict"))


class Overlap(StrictModel):
    problem_framing: Finding
    core_mechanism: Finding
    key_insight: Finding
    application_domain: Finding


# Unmodified from allenai/novelty-eval, retrieval_common.py (Apache-2.0).
def _select_candidates_per_query(unique_candidates: List[Dict], top_k: int) -> List[Dict]:
    """Select up to top_k candidates with per-query quota and round-robin fill."""
    query_groups: Dict[str, List[Dict]] = defaultdict(list)
    for c in unique_candidates:
        query_groups[c.get('source_query', '')].append(c)

    n_per_query = math.floor(top_k / len(query_groups)) if query_groups else top_k

    selected: List[Dict] = []
    surplus: Dict[str, List[Dict]] = {}
    for q, papers in query_groups.items():
        selected.extend(papers[:n_per_query])
        surplus[q] = list(papers[n_per_query:])

    # Round-robin fill to reach top_k
    query_keys = list(query_groups.keys())
    i = 0
    while len(selected) < top_k:
        advanced = False
        for _ in range(len(query_keys)):
            q = query_keys[i % len(query_keys)]
            i += 1
            if surplus[q]:
                selected.append(surplus[q].pop(0))
                advanced = True
                break
        if not advanced:
            break

    return selected[:top_k]


def shortlist(ordered, duplicates, queries, attempts, cap, primary):
    """Use actual hits of each work, including the metadata version of a saved body."""
    hits = {q: set() for q in queries}
    for attempt in attempts:
        if attempt.get("query") in hits:
            hits[attempt["query"]].update(attempt["document_ids"])
    versions = {did: set(group) for group in duplicates for did in group}
    assigned = defaultdict(int)
    candidates = []
    for doc in ordered:
        routes = [q for q, ids in hits.items() if ids.intersection(versions.get(doc.id, {doc.id}))]
        # A multi-route hit gets one slot. Reserve scarce routes before broad ones.
        route = min(routes, key=lambda q: (assigned[q], len(hits[q]))) if routes else None
        assigned[route] += 1
        candidates.append({"id": doc.id, "source_query": route, "queries": routes})
    selected = _select_candidates_per_query(candidates, cap)
    ids = {c["id"] for c in selected}
    if primary and primary.id not in ids and selected:
        ids.remove(selected[-1]["id"])
        ids.add(primary.id)
    return [d for d in ordered if d.id in ids] + [d for d in ordered if d.id not in ids], candidates


def compare(axes, records, complete):
    """Apply the five levels to one publication at a time. No novelty inference from missing data."""
    papers = []
    union = set()
    for rec in records:
        if rec["claim_id"] != "P2":
            continue
        overlap = rec.get("overlap", {})
        matches, partial, differences, unknown = [], [], [], []
        for key, label in AXES.items():
            finding = overlap.get(key)
            verdict = finding["verdict"] if finding and axes[key] else "unknown"
            {"match": matches, "partial": partial, "different": differences, "unknown": unknown}[verdict].append(label)
        union.update(matches)
        limits = list(rec["issues"])
        if rec["same_experiment"] != "yes" or rec.get("overlap_conflict"):
            limits.append("未核实同一实验")
        if model_reading_has_gap(rec["reading_scope"]):
            limits.append("正文未读全")
        level = None if limits or unknown or partial else 5 - len(matches)
        boundary = rec["boundary"]
        delta = None
        if boundary and not limits and any(
            axes[k] and f["verdict"] == "different"
            and set(f["evidence_ids"]).intersection(boundary["evidence_ids"])
            for k, f in overlap.items()
        ):
            delta = boundary
        papers.append({
            "ref": rec["ref"], "title": rec["title"], "matches": matches, "partial": partial,
            "differences": differences, "unknown": unknown, "limits": limits, "level": level,
            "delta": delta,
        })
    papers.sort(key=lambda p: (len(p["matches"]), len(p["partial"]), not p["limits"],
                                -len(p["unknown"])), reverse=True)
    closest = next((p for p in papers if len(p["unknown"]) < len(AXES)), None)
    split = len(union) == len(AXES) and all(len(p["matches"]) < len(AXES) for p in papers)
    # With an unresolved rival, only a verified full overlap already fixes the worst case.
    levels = [p["level"] for p in papers]
    level = min(levels) if complete and levels and None not in levels else None
    if 1 in levels:
        level = 1
    if closest:
        summary = f"最接近的单篇线索为《{closest['title']}》，四项中 {len(closest['matches'])} 项完全重合。"
        if closest["limits"]:
            summary += "仍需核实（" + "、".join(closest["limits"]) + "）。"
        elif closest["delta"]:
            summary += "与先例的差别是" + closest["delta"]["difference"] + " " + closest["delta"]["value"]
        elif closest["differences"]:
            summary += "明确不同的维度为" + "、".join(closest["differences"]) + "。"
        if closest["partial"]:
            summary += "部分重合的维度为" + "、".join(closest["partial"]) + "。"
        if closest["unknown"]:
            summary += "未能核实" + "、".join(closest["unknown"]) + "。"
        if split:
            summary += "四项分散在多篇文献中，不能拼成一篇直接先例。"
    else:
        summary = "已读材料缺少四维判断依据。" if papers else "没有可比较的先例。"
    summary += ("证据或覆盖不足，暂不定级。" if level is None else
                f"已核范围内为 L{level}，仅表示四项重合程度。")
    return {"labels": AXES, "papers": papers, "closest": closest["ref"] if closest else None,
            "split": split, "level": level, "summary": summary}
