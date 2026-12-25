import { resolveContextPolicy } from "./context-policy.mjs";
import { formatEmployeeMemoryForPrompt, formatTaskCheckpoint } from "./employee-memory.mjs";
import { searchKnowledge } from "./knowledge-context.mjs";

const KNOWLEDGE_MODES = new Set(["auto", "none", "shared", "scoped"]);

function normalizeKnowledgeMode(value) {
  const mode = String(value || "").trim().toLowerCase();
  return KNOWLEDGE_MODES.has(mode) ? mode : "auto";
}

function normalizeKnowledgeDirs(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item || "").trim()).filter(Boolean);
}

/**
 * Resolve effective knowledge isolation policy:
 * step override > employee registry entry > plan employee metadata > "auto".
 */
export function resolveKnowledgePolicy({ step, snapshot, planEmployee } = {}) {
  const stepMode = normalizeKnowledgeMode(step?.knowledge_mode);
  const empMode = normalizeKnowledgeMode(snapshot?.knowledge_mode);
  const planMode = normalizeKnowledgeMode(planEmployee?.knowledge_mode);
  const knowledgeMode =
    stepMode !== "auto"
      ? stepMode
      : empMode !== "auto"
        ? empMode
        : planMode !== "auto"
          ? planMode
          : "auto";
  const stepDirs = normalizeKnowledgeDirs(step?.knowledge_dirs);
  const empDirs = normalizeKnowledgeDirs(snapshot?.knowledge_dirs);
  const planDirs = normalizeKnowledgeDirs(planEmployee?.knowledge_dirs);
  const knowledgeDirs = stepDirs.length ? stepDirs : empDirs.length ? empDirs : planDirs;
  return { knowledgeMode, knowledgeDirs };
}

export function buildStepContext({
  workspaceRoot,
  step,
  snapshot,
  planEmployee,
  taskId,
  state,
  employeeId,
  employeeName,
  isMock,
  reusedThreadHasHistory = false,
}) {
  const { mode: contextMode, freshContext } = resolveContextPolicy({ step, snapshot, taskId });
  const { knowledgeMode, knowledgeDirs } = resolveKnowledgePolicy({ step, snapshot, planEmployee });
  const query = [state.request, step.title, step.instructions, employeeName].filter(Boolean).join("\n");

  const shouldSearchKnowledge =
    knowledgeMode === "none"
      ? false
      : knowledgeMode === "scoped" && !knowledgeDirs.length
        ? false
        : reusedThreadHasHistory
          ? knowledgeMode === "shared" || knowledgeMode === "scoped"
          : freshContext;

  const knowledge = shouldSearchKnowledge
    ? searchKnowledge(workspaceRoot, query, {
        limit: reusedThreadHasHistory ? 2 : 3,
        maxChars: reusedThreadHasHistory ? 1000 : 2000,
        ...(knowledgeDirs.length ? { knowledgeDirs } : {}),
      })
    : { text: "", entries: [] };

  const shouldInjectMemory = freshContext && !reusedThreadHasHistory;
  const employeeMemory = shouldInjectMemory
    ? formatEmployeeMemoryForPrompt(workspaceRoot, employeeId, {
        excludeMock: !isMock,
        maxPlaybookChars: 1400,
        maxMemoryChars: 1200,
        maxTaskIndexChars: 600,
        maxTotalChars: 2800,
      })
    : "";

  return {
    contextMode,
    freshContext,
    knowledgeMode,
    knowledgeDirs,
    knowledgeContext: knowledge.text,
    knowledgeEntries: knowledge.entries,
    employeeMemory,
    taskCheckpoint: contextMode === "checkpoint" ? formatTaskCheckpoint(state, step, { maxChars: 1600 }) : "",
  };
}
