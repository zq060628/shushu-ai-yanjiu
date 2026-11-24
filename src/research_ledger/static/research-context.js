"use strict";
// One contract for run-scoped navigation and resource-level refresh invalidation.
const ResearchContext = {
  title(project, job) {
    return job?.project_id === project?.id && job?.request?.question
      ? job.request.question
      : project?.name || "鼠鼠爱研究工作台";
  },
  comparisonCard(card, job) {
    const candidate = card.candidate;
    const op = job?.project_id === candidate?.project_id ? this.opportunity(job, candidate.id) : null;
    const ids = new Set(op?.comparison_ids || []);
    const comparisons = (card.comparisons || []).filter(
      (row) =>
        ids.has(row.id) && row.project_id === candidate.project_id && row.candidate_id === candidate.id,
    );
    // The graph receives only this run's comparisons; the original card stays intact.
    return { ...card, comparisons };
  },
  opportunity(job, candidateId) {
    return job?.result?.opportunities?.find((item) => item.candidate_id === candidateId) || null;
  },
  candidates(job, candidates) {
    const ids = new Set(job?.result?.candidate_ids || []);
    return candidates.filter((candidate) => ids.has(candidate.id));
  },
  changes(before, after, selectedId) {
    const changed = (a, b) => a !== b && JSON.stringify(a) !== JSON.stringify(b);
    const [oldCandidates, oldDocuments, oldJobs, oldModel] = before;
    const [candidates, documents, jobs, model] = after;
    const previous = oldJobs.find((job) => job.id === selectedId) || oldJobs[0] || null;
    const selected = jobs.find((job) => job.id === selectedId) || jobs[0] || null;
    return {
      candidates: changed(oldCandidates, candidates),
      documents: changed(oldDocuments, documents),
      model: changed(oldModel, model),
      selected: changed(previous, selected),
      history: oldJobs.length !== jobs.length || oldJobs.some((job, index) => changed(job, jobs[index])),
    };
  },
  affectsView(changes, view, atlasMode, atlasScope = "current") {
    if (view === "overview") return changes.selected || changes.documents || changes.model;
    if (view === "literature") return changes.documents || changes.selected;
    if (view === "opportunities") return changes.candidates || changes.selected || changes.documents;
    if (view === "atlas")
      return (
        changes.documents ||
        changes.selected ||
        ((atlasMode === "rounds" || atlasScope === "all") && changes.history)
      );
    if (view === "audit") return changes.selected;
    return false;
  },
  shouldDefer(changes, { background, view, atlasMode, atlasScope, modalOpen }) {
    if (!background) return false;
    if (modalOpen) return Object.values(changes).some(Boolean);
    return view !== "overview" && this.affectsView(changes, view, atlasMode, atlasScope);
  },
};
if (typeof module !== "undefined") module.exports = ResearchContext;
