"use strict";
// Pure adapters. Visual relationships never establish or aggregate scientific novelty.
const LedgerVisualData = {
  evidenceChain(card, comparisonId, facetLabels) {
    const candidate = card.candidate;
    const comparison = (card.comparisons || []).find((item) => item.id === comparisonId);
    const document = (card.documents || []).find((item) => item.id === comparison?.document_id);
    if (
      !candidate ||
      !comparison ||
      !document ||
      comparison.candidate_id !== candidate.id ||
      comparison.project_id !== candidate.project_id ||
      document.project_id !== candidate.project_id ||
      !["paper", "technical_report"].includes(document.content?.kind)
    )
      return { valid: false, facets: [], counts: {} };
    const counts = { supported: 0, different: 0, unknown: 0 };
    const facets = Object.entries(facetLabels).map(([key, label]) => {
      const record = comparison.content?.facets?.[key];
      const verdict = ["supported", "different", "unknown"].includes(record?.verdict)
        ? record.verdict
        : "unknown";
      const ids = [...new Set(record?.evidence_ids || [])];
      const evidence = ids
        .map((id) => (card.evidence || []).find((item) => item.id === id))
        .filter(
          (item) =>
            item &&
            item.project_id === candidate.project_id &&
            item.document_id === document.id &&
            typeof document.parse_hash === "string" &&
            !!document.parse_hash &&
            item.parse_hash === document.parse_hash &&
            Number.isInteger(item.start) &&
            Number.isInteger(item.end) &&
            item.start >= 0 &&
            item.end > item.start &&
            typeof item.quote === "string" &&
            Array.from(item.quote).length === item.end - item.start,
        );
      counts[verdict]++;
      return {
        key,
        label,
        verdict,
        condition: candidate.content?.facets?.[key] || "此项要求尚未记录",
        reasoning: record?.reasoning || "此项比较理由尚未记录",
        evidence,
        missingEvidenceCount: ids.length - evidence.length,
      };
    });
    return { valid: true, document, comparison, facets, counts };
  },
  comparisonReviewItems(card) {
    const report = card.comparison_review;
    if (report?.version !== "comparison-review-1") return [];
    const candidate = card.candidate;
    return (report.items || []).filter((item) => {
      if (!["setting", "constraints"].includes(item.facet)) return false;
      if (!["host_memory_vs_index_budget", "unreported_condition"].includes(item.code)) return false;
      const cmp = (card.comparisons || []).find((c) => c.id === item.comparison_id);
      const doc = (card.documents || []).find((d) => d.id === item.document_id);
      if (
        !candidate ||
        !cmp ||
        !doc ||
        cmp.project_id !== candidate.project_id ||
        cmp.candidate_id !== candidate.id ||
        doc.project_id !== candidate.project_id ||
        cmp.document_id !== doc.id ||
        cmp.review_status !== "machine_checked" ||
        cmp.content?.facets?.[item.facet]?.verdict !== "different"
      )
        return false;
      const bound = (item.evidence_ids || []).map((id) =>
        (card.evidence || []).find(
          (e) =>
            e.id === id &&
            e.project_id === candidate.project_id &&
            e.document_id === doc.id &&
            e.parse_hash === doc.parse_hash &&
            cmp.content.facets[item.facet].evidence_ids.includes(id),
        ),
      );
      if (!bound.length || bound.some((e) => !e)) return false;
      if (item.code === "unreported_condition") {
        const cue = item.reasoning_match;
        return (
          cue &&
          Number.isInteger(cue.start) &&
          Number.isInteger(cue.end) &&
          cue.start >= 0 &&
          cue.end > cue.start &&
          cmp.content.facets[item.facet].reasoning.slice(cue.start, cue.end) === cue.text
        );
      }
      const source = item.source_match;
      const ev = bound.find((e) => e.id === source?.evidence_id);
      return (
        ev &&
        source.parse_hash === doc.parse_hash &&
        Number.isInteger(source.start) &&
        Number.isInteger(source.end) &&
        source.start >= ev.start &&
        source.end <= ev.end &&
        source.end > source.start &&
        ev.quote.slice(source.start - ev.start, source.end - ev.start) === source.quote
      );
    });
  },
  researchLinks(map, docs, kind = "all") {
    if (map?.status !== "available") return [];
    const ids = new Set(docs.map((d) => d.id));
    return (map.relations || []).filter(
      (r) =>
        r.integrity === "verified" &&
        ids.has(r.source_id) &&
        ids.has(r.target_id) &&
        (kind === "all" || r.kind === kind),
    );
  },
  hasUnfetchedPage(attempt) {
    const details = attempt.details;
    if (!details?.truncated || details.pagination_followed_by_attempt_index != null) return false;
    if (
      attempt.source === "semantic_scholar" &&
      details.query_interpretation_version === "s2-query-1" &&
      Object.prototype.hasOwnProperty.call(details, "next_cursor")
    )
      return details.next_cursor != null;
    return true;
  },
  hasLegacyLocalQuery(attempt) {
    return (
      attempt.source === "local" &&
      attempt.details?.query_interpretation_version !== "local-boolean-1" &&
      /[:"()\[\]\\*“”]|(?:^|[\s()"])(?:AND|OR|NOT|ANDNOT|XOR|NEAR|WITHIN)(?=$|[\s()"])/i.test(
        attempt.query || "",
      )
    );
  },
  hasLegacyCoverage(attempt) {
    return (
      (["arxiv", "web", "github_issues"].includes(attempt.source) &&
        attempt.details?.adapter_version === "0.2") ||
      (attempt.source === "arxiv" && attempt.details?.adapter_version === "0.3") ||
      (attempt.source === "github" && attempt.details?.adapter_version === "0.1") ||
      LedgerVisualData.hasLegacyLocalQuery(attempt) ||
      LedgerVisualData.hasLegacySemanticQuery(attempt)
    );
  },
  hasLegacySemanticQuery(attempt) {
    return (
      attempt.source === "semantic_scholar" &&
      attempt.details?.query_interpretation_version !== "s2-query-1" &&
      /[-:"()\[\]\\*“”|~]|(?:^|[\s(:])[+-]|\w\+\w|(?:^|[\s()"])(?:AND|OR|NOT|ANDNOT|XOR|NEAR|WITHIN)(?=$|[\s()"])/i.test(
        attempt.query || "",
      )
    );
  },
  hasMetadataGap(attempt) {
    return (
      LedgerVisualData.hasLegacyCoverage(attempt) ||
      [
        "pagination_unknown",
        "source_incomplete",
        "pagination_error",
        "invalid_edge_count",
        "missing_abstract_count",
        "text_truncated",
        "text_extraction_incomplete",
        "unknown_date_count",
        "undated_documents",
      ].some((key) => !!attempt.details?.[key])
    );
  },
  coverageLabel(attempt) {
    if (attempt.status !== "succeeded") return "请求未成功，覆盖未确认";
    if (LedgerVisualData.hasMetadataGap(attempt)) return "覆盖有缺口，查看运行记录";
    if (LedgerVisualData.hasUnfetchedPage(attempt)) return "结果有截断";
    return "按已记录范围返回";
  },
  selectedStage(steps, remembered, current) {
    return [remembered, current, "plan", steps[0]?.key].find((key) => steps.some((step) => step.key === key));
  },
  workflowSteps(job, stages) {
    return stages.map((step) => {
      if (step.status === "skipped") return step;
      let status = step.status;
      if (
        job.stage === step.key &&
        ["needs_attention", "cancelled"].includes(job.status) &&
        status !== "done"
      )
        status = "failed";
      const attempts = (job.attempts || []).filter((a) =>
        step.key === "retrieve"
          ? a.stage === "discovery"
          : step.key === "countercheck" && a.stage?.startsWith("counter:"),
      );
      if (status === "done" && attempts.length) {
        if (attempts.every((a) => a.status !== "succeeded")) status = "failed";
        else if (
          attempts.some(
            (a) =>
              a.status !== "succeeded" ||
              LedgerVisualData.hasMetadataGap(a) ||
              LedgerVisualData.hasUnfetchedPage(a),
          )
        )
          status = "partial";
      }
      if (
        step.key === "countercheck" &&
        status === "done" &&
        job.result?.opportunities?.length &&
        !job.result.opportunities.some((item) => item.comparison_ids?.length)
      )
        status = "empty";
      return { ...step, status };
    });
  },
  latestComparisons(card, confirmedOnly = false) {
    const latest = new Map();
    [...(card.comparisons || [])]
      .sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""))
      .forEach((c) => latest.set(c.document_id, c));
    return [...latest.values()].filter((c) => !confirmedOnly || c.review_status === "human_confirmed");
  },
  branches(job, docs, mode = "queries") {
    const visible = new Set(docs.map((d) => d.id));
    if (mode === "themes")
      return (Array.isArray(job?.result?.themes) ? job.result.themes : [])
        .filter((t) => t && typeof t.name === "string" && t.name.trim() && Array.isArray(t.document_ids))
        .map((t, i) => ({
          id: "theme-" + i,
          title: t.name,
          description: t.description,
          semantic: true,
          documentIds: [...new Set(t.document_ids)].filter((id) => visible.has(id)),
          attempts: [],
        }));
    const groups = new Map();
    (job?.attempts || []).forEach((a, i) => {
      const key = a.query;
      if (!groups.has(key))
        groups.set(key, { id: "query-" + i, title: key, semantic: false, documentIds: [], attempts: [] });
      const group = groups.get(key);
      group.attempts.push(a);
      group.documentIds = [
        ...new Set([...group.documentIds, ...(a.document_ids || []).filter((id) => visible.has(id))]),
      ];
    });
    return [...groups.values()];
  },
  themeCoverage(job, docs) {
    const branches = LedgerVisualData.branches(job, docs, "themes");
    const scientific = docs.filter((d) => ["paper", "technical_report"].includes(d.content.kind));
    const assigned = new Set(branches.flatMap((b) => b.documentIds));
    return {
      themes: branches.length,
      papers: scientific.length,
      assigned: scientific.filter((d) => assigned.has(d.id)).length,
      unassignedIds: scientific.filter((d) => !assigned.has(d.id)).map((d) => d.id),
      status: branches.length
        ? "available"
        : !job
          ? "no_run"
          : ["queued", "running"].includes(job.status)
            ? "pending"
            : job.request?.mode === "collect"
              ? "collected"
              : job.request?.recheck_candidate_id
                ? "recheck"
                : "no_themes",
    };
  },
  citationEdges(docs, attempts = []) {
    const canonical = new Map();
    docs
      .filter((d) => ["paper", "technical_report"].includes(d.content.kind))
      .forEach((d) => {
        const key = d.external_id || d.content.external_id;
        const previous = canonical.get(key);
        if (
          !previous ||
          (previous.content.referenced_works == null && d.content.referenced_works != null) ||
          (d.content.referenced_works != null && (d.imported_at || "") > (previous.imported_at || ""))
        )
          canonical.set(key, d);
      });
    const edges = [];
    let outside = 0;
    for (const [external, doc] of canonical) {
      for (const target of new Set(doc.content.referenced_works || [])) {
        if (target === external) continue;
        const dest = canonical.get(target);
        if (dest) edges.push({ source: doc.id, target: dest.id, kind: "cites", recordId: doc.id });
        else outside++;
      }
    }
    const byId = new Map(docs.map((d) => [d.id, canonical.get(d.external_id || d.content.external_id)]));
    const recordedWorks = new Set(
      [...canonical.values()].filter((d) => d.content.referenced_works != null).map((d) => d.id),
    );
    const known = new Set(edges.map((e) => e.source + "|" + e.target));
    attempts.forEach((a, i) => {
      if (
        a.source !== "citation_chain" ||
        a.status !== "succeeded" ||
        !["references", "citations"].includes(a.direction)
      )
        return;
      const seed = byId.get(a.seed_document_id) || canonical.get(a.seed);
      if (!seed) return;
      recordedWorks.add(seed.id);
      for (const id of new Set(a.document_ids || [])) {
        const other = byId.get(id);
        if (!other) {
          outside++;
          continue;
        }
        const source = a.direction === "references" ? seed.id : other.id;
        const target = a.direction === "references" ? other.id : seed.id;
        const key = source + "|" + target;
        if (source === target || known.has(key)) continue;
        known.add(key);
        edges.push({ source, target, kind: "cites", recordId: "attempt-" + i });
      }
    });
    return { edges, outside, recorded: recordedWorks.size };
  },
  roundDelta(current, previous) {
    const before = new Set(previous?.result?.document_ids || []),
      after = new Set(current?.result?.document_ids || []);
    return {
      added: [...after].filter((id) => !before.has(id)),
      absent: [...before].filter((id) => !after.has(id)),
      common: [...after].filter((id) => before.has(id)),
    };
  },
  timeline(card) {
    return [...(card.events || [])].sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
  },
};
if (typeof module !== "undefined") module.exports = LedgerVisualData;
