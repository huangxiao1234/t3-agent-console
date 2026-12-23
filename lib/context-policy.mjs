export const CONTEXT_POLICIES = ["auto", "resume", "fresh", "checkpoint"];

export function normalizeContextPolicy(value) {
  const policy = String(value || "auto").trim().toLowerCase();
  return CONTEXT_POLICIES.includes(policy) ? policy : "auto";
}

/**
 * Decide how a step should be dispatched to an employee thread.
 * - auto: same-task continuation resumes the thread; new task starts fresh.
 * - resume: keep the thread's conversation history (freshContext=false).
 * - fresh: reset conversation history (freshContext=true) and inject the
 *   employee's long-term experience pack + retrieved knowledge summaries.
 * - checkpoint: reset history, inject a compact framework-generated checkpoint
 *   of the task state (previous PASS summaries + current inputs/outputs).
 */
export function resolveContextPolicy({ step, snapshot, taskId }) {
  const requested = normalizeContextPolicy(step?.context_policy);
  if (requested === "resume") return { requested, mode: "resume", freshContext: false };
  if (requested === "fresh") return { requested, mode: "fresh", freshContext: true };
  if (requested === "checkpoint") return { requested, mode: "checkpoint", freshContext: true };
  const sameTaskThread =
    snapshot?.status === "active" &&
    Boolean(snapshot?.threadId) &&
    snapshot?.last_task_id === taskId;
  if (sameTaskThread) return { requested, mode: "resume", freshContext: false };
  return { requested, mode: "fresh", freshContext: true };
}
