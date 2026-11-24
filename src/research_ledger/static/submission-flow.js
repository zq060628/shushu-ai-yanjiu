"use strict";
// A received task is accepted even if fetching its progress subsequently fails.
// Context checks fence UI effects; they do not cancel or replay server work.
(function (root) {
  function createSubmissionFlow() {
    const pending = new Map();
    return {
      isPending(scope) {
        return pending.has(scope);
      },
      run(scope, steps) {
        if (pending.has(scope)) return pending.get(scope);
        const operation = Promise.resolve()
          .then(async () => {
            if (!steps.isCurrent()) return { status: "abandoned_before_send" };
            let result;
            try {
              result = await steps.send();
            } catch (error) {
              if (steps.isCurrent()) steps.onRejected(error);
              return { status: "rejected" };
            }
            if (!steps.isCurrent()) return { status: "accepted_in_background" };
            let refreshError = null;
            try {
              steps.onAccepted(result);
              await steps.refresh();
            } catch (error) {
              refreshError = error;
            }
            if (steps.isCurrent()) steps.onSettled(result, refreshError);
            return { status: refreshError ? "accepted_refresh_failed" : "accepted" };
          })
          .finally(() => {
            pending.delete(scope);
            if (steps.isCurrent()) steps.onFinally();
          });
        pending.set(scope, operation);
        return operation;
      },
    };
  }
  root.LedgerSubmissionFlow = { createSubmissionFlow };
  if (typeof module !== "undefined" && module.exports) module.exports = root.LedgerSubmissionFlow;
})(globalThis);
