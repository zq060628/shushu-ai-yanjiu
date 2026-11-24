"use strict";
const ResearchPriority = {
  ordered(candidates, dimension = "value") {
    const order = { pilot_review: 0, needs_review: 1, blocked: 2 };
    return [...candidates].sort((a, b) => {
      const bucket = (order[a.priority?.bucket] ?? 1) - (order[b.priority?.bucket] ?? 1);
      if (bucket) return bucket;
      const av = a.priority?.scores?.[dimension] ?? -1;
      const bv = b.priority?.scores?.[dimension] ?? -1;
      return bv - av || (a.created_at || "").localeCompare(b.created_at || "") || a.id.localeCompare(b.id);
    });
  },
};
if (typeof module !== "undefined") module.exports = ResearchPriority;
