import { resolveContextPolicy } from "./context-policy.mjs";
import { formatEmployeeMemoryForPrompt, formatTaskCheckpoint } from "./employee-memory.mjs";
import { searchKnowledge } from "./knowledge-context.mjs";

export function buildStepContext({ workspaceRoot, step, snapshot, taskId, state, employeeId, employeeName, isMock }) {
  const { mode: contextMode, freshContext } = resolveContextPolicy({ step, snapshot, taskId });
  const query = [state.request, step.title, step.instructions, employeeName].filter(Boolean).join("\n");
  const knowledge = freshContext
    ? searchKnowledge(workspaceRoot, query, { limit: 3, maxChars: 2400 })
    : { text: "", entries: [] };
  return {
    contextMode, freshContext,
    knowledgeContext: knowledge.text,
    knowledgeEntries: knowledge.entries,
    employeeMemory: freshContext
      ? formatEmployeeMemoryForPrompt(workspaceRoot, employeeId, { excludeMock: !isMock }) : "",
    taskCheckpoint: contextMode === "checkpoint" ? formatTaskCheckpoint(state, step, { maxChars: 2000 }) : "",
  };
}
