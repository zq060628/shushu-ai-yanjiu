"use strict";
// Read-only selectors. Filtering never changes the evidence or a formal verdict.
const CandidateQuery = {
  filter(
    candidates,
    { query = "", scope = "all", lifecycle = "all", gap = "all" } = {},
    job = null,
    gapLabels = {},
  ) {
    const current = new Set(job?.result?.candidate_ids || []);
    const terms = query.normalize("NFKC").toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    return candidates.filter((candidate) => {
      if (scope === "current" && !current.has(candidate.id)) return false;
      if (lifecycle !== "all" && candidate.lifecycle !== lifecycle) return false;
      if (gap !== "all" && candidate.content.gap_type !== gap) return false;
      const text = [
        candidate.id,
        candidate.content.title,
        candidate.content.claim,
        gapLabels[candidate.content.gap_type],
      ]
        .filter(Boolean)
        .join(" ")
        .normalize("NFKC")
        .toLocaleLowerCase();
      return terms.every((term) => text.includes(term));
    });
  },
};
if (typeof module !== "undefined") module.exports = CandidateQuery;
