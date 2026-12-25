import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nowIso, readJson, writeJsonAtomic } from "./workspace.mjs";

const SCHEMA_PATH = path.resolve(fileURLToPath(new URL("../engine/step.schema.json", import.meta.url)));
const STEP_SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_PATH, "utf8"));
const STEP_FIELDS = STEP_SCHEMA.properties;
const PLAN_STEP_KEYS = new Set(Object.keys(STEP_FIELDS));
const CONTEXT_POLICIES = new Set(STEP_FIELDS.context_policy.enum);
const OUTPUT_POLICIES = new Set(STEP_FIELDS.output_policy.enum);
const KNOWLEDGE_MODES = new Set(STEP_FIELDS.knowledge_mode.enum);
const STEP_DEFAULTS = Object.fromEntries(
  Object.entries(STEP_FIELDS)
    .filter(([, def]) => Object.prototype.hasOwnProperty.call(def, "default"))
    .map(([key, def]) => [key, def.default]),
);

const SCHEMA_VERSION = 2;
const TASK_STATUSES = new Set(["INIT", "RUNNING", "WAITING_APPROVAL", "BLOCKED", "DONE"]);
const STEP_STATUSES = new Set(["PENDING", "RUNNING", "PASS", "BLOCKED", "SKIPPED"]);
const STEP_RESULTS = new Set(["PASS", "FAIL", "BLOCKED", "SKIP"]);
const REGISTRY_STATUSES = new Set(["uninitialized", "active", "retired"]);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export class FlowError extends Error {
  constructor(message) {
    super(message);
    this.name = "FlowError";
  }
}

function isInt(value) {
  return typeof value === "number" && Number.isInteger(value);
}

function isNonEmptyStr(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validateId(value, label) {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    throw new FlowError(`${label} 必须匹配 [A-Za-z0-9][A-Za-z0-9_.-]*，当前为: ${JSON.stringify(value)}`);
  }
  return value;
}

function validateOutputPath(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new FlowError(`${label} 必须是非空路径字符串`);
  }
  const text = value.trim();
  if (path.isAbsolute(text) || path.posix.isAbsolute(text) || path.win32.isAbsolute(text) || text.startsWith("~")) {
    throw new FlowError(`${label} 必须是工作区内相对路径，不能是绝对路径: ${JSON.stringify(value)}`);
  }
  const normalized = path.posix.normalize(text.replace(/\\/g, "/"));
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new FlowError(`${label} 不允许越出工作区: ${JSON.stringify(value)}`);
  }
  return text;
}

function stringList(value, label) {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return [value];
  if (!Array.isArray(value) || !value.every((x) => typeof x === "string")) {
    throw new FlowError(`${label} 必须是字符串或字符串列表`);
  }
  return [...value];
}

function stateFilePath(taskDir) {
  return path.join(taskDir, "STATE.json");
}

function loadState(taskDir) {
  const file = stateFilePath(taskDir);
  let data;
  try {
    data = readJson(file, "STATE.json");
  } catch (error) {
    throw new FlowError(error.message);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new FlowError(`STATE.json 顶层必须是对象: ${file}`);
  }
  return data;
}

function saveState(taskDir, state) {
  state.state_version = (Number(state.state_version) || 0) + 1;
  state.updated_at = nowIso();
  writeJsonAtomic(stateFilePath(taskDir), state);
}

function loadJsonFile(filePath, label) {
  try {
    return readJson(filePath, label);
  } catch (error) {
    throw new FlowError(error.message);
  }
}

function stepMap(state) {
  if (!Array.isArray(state.steps)) throw new FlowError("STATE.json 中 steps 必须是数组");
  const map = new Map();
  for (const step of state.steps) {
    if (!step || typeof step !== "object" || !("id" in step)) {
      throw new FlowError("STATE.json 存在非法 step 条目");
    }
    map.set(step.id, step);
  }
  return map;
}

function getStep(state, stepId) {
  const map = stepMap(state);
  if (!map.has(stepId)) throw new FlowError(`step 不存在: ${stepId}`);
  return map.get(stepId);
}

function depSatisfied(status) {
  return status === "PASS" || status === "SKIPPED";
}

function readySteps(state) {
  const byId = stepMap(state);
  return (state.steps || []).filter((step) => {
    if (step.status !== "PENDING") return false;
    const deps = Array.isArray(step.depends_on) ? step.depends_on : [];
    return deps.every((dep) => byId.has(dep) && depSatisfied(byId.get(dep).status));
  });
}

function allStepsComplete(state) {
  const steps = state.steps || [];
  return steps.length > 0 && steps.every((s) => s.status === "PASS" || s.status === "SKIPPED");
}

function appendHistory(state, entry) {
  if (!Array.isArray(state.history)) state.history = [];
  state.history.push(entry);
}

function refreshTaskStatus(state) {
  if (state.approval?.pending) {
    state.status = "WAITING_APPROVAL";
    return;
  }
  if (["INIT", "BLOCKED", "DONE", "WAITING_APPROVAL"].includes(state.status)) return;
  state.status = allStepsComplete(state) ? "DONE" : "RUNNING";
}

function validateGraph(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  for (const step of steps) {
    for (const dep of step.depends_on || []) {
      if (!byId.has(dep)) throw new FlowError(`step ${step.id} 依赖不存在的 step: ${dep}`);
    }
  }
  const color = new Map();
  const stack = [];
  const visit = (node) => {
    color.set(node, 1);
    stack.push(node);
    for (const dep of byId.get(node).depends_on || []) {
      if (color.get(dep) === 1) {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep];
        throw new FlowError(`step 依赖存在环: ${cycle.join(" -> ")}`);
      }
      if (!color.get(dep)) visit(dep);
    }
    stack.pop();
    color.set(node, 2);
  };
  for (const step of steps) {
    if (!color.get(step.id)) visit(step.id);
  }
}

function normalizePlanEmployees(planData, steps) {
  if (!planData || typeof planData !== "object" || Array.isArray(planData)) return {};
  const raw = planData.employees;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new FlowError("计划 employees 必须是对象（employee_id -> 元数据）");
  }
  const allowed = new Set(["name", "role", "role_file", "description", "knowledge_mode", "knowledge_dirs", "environmentId"]);
  const result = {};
  for (const [employeeId, meta] of Object.entries(raw)) {
    validateId(employeeId, "employees.<id>");
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
      throw new FlowError(`employees.${employeeId} 必须是对象`);
    }
    const unknown = Object.keys(meta).filter((k) => !allowed.has(k)).sort();
    if (unknown.length) throw new FlowError(`employees.${employeeId} 含未知字段: ${unknown.join(", ")}`);
    const roleFile = meta.role_file;
    if (roleFile !== undefined && roleFile !== null && !isNonEmptyStr(roleFile)) {
      throw new FlowError(`employees.${employeeId}.role_file 必须是非空字符串`);
    }
    const name = meta.name !== undefined ? meta.name : meta.role !== undefined ? meta.role : employeeId;
    if (!isNonEmptyStr(name)) throw new FlowError(`employees.${employeeId}.name 必须是非空字符串`);
    const description = meta.description === undefined ? "" : meta.description;
    if (typeof description !== "string") throw new FlowError(`employees.${employeeId}.description 必须是字符串`);
    const entry = { name, role_file: roleFile ?? null, description };
    if (meta.knowledge_mode !== undefined && meta.knowledge_mode !== null) {
      if (typeof meta.knowledge_mode !== "string" || !KNOWLEDGE_MODES.has(meta.knowledge_mode)) {
        throw new FlowError(`employees.${employeeId}.knowledge_mode 必须是 ${[...KNOWLEDGE_MODES].sort().join(", ")} 之一`);
      }
      entry.knowledge_mode = meta.knowledge_mode;
    }
    if (meta.knowledge_dirs !== undefined && meta.knowledge_dirs !== null) {
      const kdirs = stringList(meta.knowledge_dirs, `employees.${employeeId}.knowledge_dirs`);
      entry.knowledge_dirs = kdirs.map((item, idx) => validateId(item.trim(), `employees.${employeeId}.knowledge_dirs[${idx}]`));
    }
    if (meta.environmentId !== undefined && meta.environmentId !== null) {
      if (typeof meta.environmentId !== "string") {
        throw new FlowError(`employees.${employeeId}.environmentId 必须是字符串`);
      }
      entry.environmentId = meta.environmentId.trim();
    }
    result[employeeId] = entry;
  }
  if (Object.keys(result).length) {
    const undeclared = [...new Set(steps.map((s) => s.employee))].filter((id) => !(id in result)).sort();
    if (undeclared.length) {
      throw new FlowError(`steps 引用了未在计划 employees 中声明的员工: ${undeclared.join(", ")}`);
    }
  }
  return result;
}

function normalizePlan(planData, defaultMaxRetries) {
  let rawSteps;
  if (Array.isArray(planData)) {
    rawSteps = planData;
  } else if (planData && typeof planData === "object") {
    const unknownTop = Object.keys(planData).filter((k) => !["steps", "employees", "description"].includes(k)).sort();
    if (unknownTop.length) throw new FlowError(`计划顶层含未知字段: ${unknownTop.join(", ")}`);
    if ("description" in planData && typeof planData.description !== "string") {
      throw new FlowError("计划 description 必须是字符串");
    }
    rawSteps = planData.steps;
  } else {
    throw new FlowError("计划文件必须是数组，或含 steps 数组的对象");
  }
  if (!Array.isArray(rawSteps) || !rawSteps.length) {
    throw new FlowError("计划至少需要 1 个 step");
  }
  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < rawSteps.length; i += 1) {
    const raw = rawSteps[i];
    const where = `steps[${i + 1}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new FlowError(`${where} 必须是对象`);
    const unknown = Object.keys(raw).filter((k) => !PLAN_STEP_KEYS.has(k)).sort();
    if (unknown.length) throw new FlowError(`${where} 含未知字段: ${unknown.join(", ")}`);
    const id = validateId(raw.id, `${where}.id`);
    if (seen.has(id)) throw new FlowError(`step id 重复: ${id}`);
    seen.add(id);
    const employee = validateId(raw.employee, `${where}.employee`);
    const title = raw.title === undefined ? id : raw.title;
    if (typeof title !== "string" || !title.trim()) throw new FlowError(`${where}.title 必须是非空字符串`);
    const depRaw = raw.depends_on === undefined ? [] : raw.depends_on;
    if (!Array.isArray(depRaw) || !depRaw.every((d) => typeof d === "string")) {
      throw new FlowError(`${where}.depends_on 必须是字符串列表`);
    }
    const depends_on = [];
    for (const dep of depRaw) {
      validateId(dep, `${where}.depends_on`);
      if (dep === id) throw new FlowError(`step ${id} 不能依赖自身`);
      if (!depends_on.includes(dep)) depends_on.push(dep);
    }
    const instructions = raw.instructions === undefined ? "" : raw.instructions;
    if (typeof instructions !== "string") throw new FlowError(`${where}.instructions 必须是字符串`);
    const inputs = stringList(raw.inputs, `${where}.inputs`);
    const outputs = stringList(raw.outputs, `${where}.outputs`).map((item, idx) =>
      validateOutputPath(item, `${where}.outputs[${idx}]`),
    );
    const acceptance = stringList(raw.acceptance, `${where}.acceptance`);
    const rawRetries = raw.max_retries === undefined ? null : raw.max_retries;
    if (rawRetries !== null && (!isInt(rawRetries) || rawRetries < 0)) {
      throw new FlowError(`${where}.max_retries 必须是非负整数`);
    }
    const context_policy = raw.context_policy === undefined ? STEP_DEFAULTS.context_policy : raw.context_policy;
    if (typeof context_policy !== "string" || !CONTEXT_POLICIES.has(context_policy)) {
      throw new FlowError(`${where}.context_policy 必须是 ${[...CONTEXT_POLICIES].sort().join(", ")} 之一`);
    }
    const role_file = raw.role_file === undefined ? STEP_DEFAULTS.role_file : raw.role_file;
    if (typeof role_file !== "string") throw new FlowError(`${where}.role_file 必须是字符串`);
    const output_policy = raw.output_policy === undefined ? STEP_DEFAULTS.output_policy : raw.output_policy;
    if (typeof output_policy !== "string" || !OUTPUT_POLICIES.has(output_policy)) {
      throw new FlowError(`${where}.output_policy 必须是 compat 或 strict`);
    }
    const knowledge_mode = raw.knowledge_mode === undefined ? STEP_DEFAULTS.knowledge_mode : raw.knowledge_mode;
    if (typeof knowledge_mode !== "string" || !KNOWLEDGE_MODES.has(knowledge_mode)) {
      throw new FlowError(`${where}.knowledge_mode 必须是 ${[...KNOWLEDGE_MODES].sort().join(", ")} 之一`);
    }
    const knowledge_dirs = stringList(raw.knowledge_dirs, `${where}.knowledge_dirs`).map((item, idx) =>
      validateId(item.trim(), `${where}.knowledge_dirs[${idx}]`),
    );
    normalized.push({
      id,
      title: title.trim(),
      employee,
      depends_on,
      instructions,
      inputs,
      outputs,
      acceptance,
      max_retries: rawRetries === null ? defaultMaxRetries : rawRetries,
      context_policy,
      role_file: role_file.trim(),
      output_policy,
      knowledge_mode,
      knowledge_dirs,
    });
  }
  validateGraph(normalized);
  normalizePlanEmployees(planData, normalized);
  return normalized;
}

function newStepState(spec, defaultMaxRetries) {
  return {
    id: spec.id,
    title: spec.title,
    employee: spec.employee,
    depends_on: [...spec.depends_on],
    instructions: spec.instructions,
    inputs: [...spec.inputs],
    outputs: [...spec.outputs],
    acceptance: [...spec.acceptance],
    max_retries: spec.max_retries ?? defaultMaxRetries,
    context_policy: spec.context_policy ?? STEP_DEFAULTS.context_policy,
    role_file: spec.role_file ?? STEP_DEFAULTS.role_file,
    output_policy: spec.output_policy ?? STEP_DEFAULTS.output_policy,
    knowledge_mode: spec.knowledge_mode ?? STEP_DEFAULTS.knowledge_mode,
    knowledge_dirs: [...(spec.knowledge_dirs ?? STEP_DEFAULTS.knowledge_dirs)],
    status: "PENDING",
    attempt: 0,
    retry_count: 0,
    last_result: null,
    summary: null,
    artifacts: [],
    failure_class: null,
    started_at: null,
    finished_at: null,
    dispatch_id: null,
  };
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => deepEqual(item, b[idx]));
  }
  return false;
}

function stepDefinitionMatches(existing, spec) {
  for (const [key, value] of Object.entries(spec)) {
    if (key === "id" || key === "max_retries") continue;
    const prev = existing[key] === undefined ? STEP_DEFAULTS[key] : existing[key];
    if (!deepEqual(prev, value)) return false;
  }
  return true;
}

function collectDependents(steps, rootId) {
  const result = [];
  const queue = [rootId];
  while (queue.length) {
    const current = queue.shift();
    for (const step of steps) {
      if ((step.depends_on || []).includes(current) && !result.includes(step.id)) {
        result.push(step.id);
        queue.push(step.id);
      }
    }
  }
  return result;
}

function applyPlan(state, planData, replace, now) {
  const defaultRetries = isInt(state.max_retries) && state.max_retries >= 0 ? state.max_retries : 3;
  const specs = normalizePlan(planData, defaultRetries);
  const employeesMeta = normalizePlanEmployees(planData, specs);
  const oldSteps = Array.isArray(state.steps) ? state.steps : [];
  const oldById = new Map(oldSteps.filter((s) => s && typeof s === "object").map((s) => [s.id, s]));
  if (oldSteps.length && !replace) throw new FlowError("任务已有 steps；如需替换计划请传 --replace");
  if (replace && oldSteps.some((s) => s.status === "RUNNING")) {
    throw new FlowError("存在 RUNNING 的 step，不能替换计划；请先等待/结束运行中的步骤");
  }

  const changedRoots = [];
  const budgetUpdated = [];
  const nextVersion = (Number(state.plan_version) || 0) + 1;
  const newSteps = [];
  for (const spec of specs) {
    const existing = oldById.get(spec.id);
    const oldMeta = state.plan_employees?.[spec.employee] || {};
    const newMeta = employeesMeta[spec.employee] || {};
    const sameRole = Boolean(spec.role_file) || (oldMeta.role_file ?? null) === (newMeta.role_file ?? null);
    if (existing && sameRole && stepDefinitionMatches(existing, spec)) {
      if (existing.max_retries !== spec.max_retries) {
        existing.max_retries = spec.max_retries;
        budgetUpdated.push(spec.id);
      }
      newSteps.push(existing);
    } else {
      if (existing) {
        changedRoots.push(spec.id);
        appendHistory(state, {
          step_id: spec.id,
          employee: existing.employee,
          attempt: Number(existing.attempt) || 0,
          result: "RESET",
          failure_class: null,
          summary: `plan v${nextVersion} changed step definition`,
          artifacts: [],
          retry_count: Number(existing.retry_count) || 0,
          task_status: state.status,
          recorded_at: now,
        });
      }
      newSteps.push(newStepState(spec, defaultRetries));
    }
  }

  const specById = new Map(specs.map((s) => [s.id, s]));
  const changedSet = new Set(changedRoots);
  const invalidatedIds = [];
  for (const rootId of changedRoots) {
    for (const depId of collectDependents(newSteps, rootId)) {
      if (!oldById.has(depId) || changedSet.has(depId) || invalidatedIds.includes(depId)) continue;
      invalidatedIds.push(depId);
    }
  }
  for (let i = 0; i < newSteps.length; i += 1) {
    if (!invalidatedIds.includes(newSteps[i].id)) continue;
    const step = newSteps[i];
    appendHistory(state, {
      step_id: step.id,
      employee: step.employee,
      attempt: Number(step.attempt) || 0,
      result: "RESET",
      failure_class: null,
      summary: `plan v${nextVersion} invalidated by upstream change`,
      artifacts: [],
      retry_count: Number(step.retry_count) || 0,
      task_status: state.status,
      recorded_at: now,
    });
    newSteps[i] = newStepState(specById.get(step.id), defaultRetries);
  }

  state.steps = newSteps;
  state.plan_employees = employeesMeta;
  state.plan_version = nextVersion;
  if (!Array.isArray(state.plan_history)) state.plan_history = [];
  state.plan_history.push({
    version: nextVersion,
    applied_at: now,
    replaced: oldSteps.length > 0,
    step_ids: newSteps.map((s) => s.id),
    employee_ids: [...new Set(newSteps.map((s) => s.employee))].sort(),
    preserved_step_ids: newSteps
      .map((s) => s.id)
      .filter((id) => oldById.has(id) && !changedSet.has(id) && !invalidatedIds.includes(id)),
    changed_step_ids: changedRoots,
    invalidated_step_ids: invalidatedIds,
    budget_updated_step_ids: budgetUpdated,
  });

  if (state.approval?.pending) state.status = "WAITING_APPROVAL";
  else if (allStepsComplete(state)) {
    state.status = "DONE";
    state.last_error = null;
  } else if (newSteps.some((s) => s.status === "BLOCKED")) state.status = "BLOCKED";
  else {
    state.status = "RUNNING";
    state.last_error = null;
  }
  return newSteps;
}

function finishHistoryEntry(state, step, result, summary, artifacts, failureClass, now) {
  appendHistory(state, {
    step_id: step.id,
    employee: step.employee,
    attempt: Number(step.attempt) || 0,
    result,
    failure_class: failureClass,
    summary,
    artifacts: [...artifacts],
    retry_count: Number(step.retry_count) || 0,
    dispatch_id: step.dispatch_id ?? null,
    task_status: state.status,
    recorded_at: now,
  });
}

export function flowInit({ taskDir, taskId, request, planPath = "", maxRetries = 3, force = false }) {
  validateId(taskId, "task_id");
  if (!isNonEmptyStr(request)) throw new FlowError("--request 不能为空");
  if (!isInt(maxRetries) || maxRetries < 0) throw new FlowError("--max-retries 必须是非负整数");
  const file = stateFilePath(taskDir);
  if (fs.existsSync(file) && !force) {
    throw new FlowError(`STATE.json 已存在，拒绝覆盖（如需重建用新的 task_id 或显式 --force）: ${file}`);
  }
  const now = nowIso();
  const state = {
    schema_version: SCHEMA_VERSION,
    task_id: taskId,
    request: request.trim(),
    status: "INIT",
    task_dir: String(taskDir),
    max_retries: maxRetries,
    created_at: now,
    updated_at: now,
    state_version: 1,
    plan_version: 0,
    plan_employees: {},
    steps: [],
    plan_history: [],
    history: [],
    approval: {
      pending: false,
      step: null,
      reason: null,
      requested_at: null,
      resolved_at: null,
      decision: null,
      note: null,
    },
    last_error: null,
  };
  if (planPath) {
    applyPlan(state, loadJsonFile(planPath, "计划文件"), false, now);
  }
  writeJsonAtomic(file, state);
  return {
    task_id: taskId,
    task_dir: String(taskDir),
    task_status: state.status,
    steps: state.steps.map((s) => s.id),
  };
}

export function flowPlan({ taskDir, planPath, replace = false }) {
  const state = loadState(taskDir);
  const steps = applyPlan(state, loadJsonFile(planPath, "计划文件"), Boolean(replace), nowIso());
  saveState(taskDir, state);
  return {
    task_id: state.task_id,
    task_status: state.status,
    plan_version: state.plan_version,
    steps: steps.map((s) => ({
      id: s.id,
      employee: s.employee,
      depends_on: s.depends_on,
      status: s.status,
    })),
  };
}

export function flowReady({ taskDir }) {
  const state = loadState(taskDir);
  const approvalPending = Boolean(state.approval?.pending);
  const ready = state.status === "RUNNING" && !approvalPending ? readySteps(state) : [];
  return {
    task_id: state.task_id,
    task_status: state.status,
    approval_pending: approvalPending,
    ready,
  };
}

export function flowStart({ taskDir, step: stepId, dispatchId = "" }) {
  const state = loadState(taskDir);
  const step = getStep(state, stepId);
  if (state.approval?.pending) throw new FlowError("存在待审批事项，先 resolve-approval 再继续");
  if (state.status !== "RUNNING") throw new FlowError(`任务状态为 ${state.status}，只有 RUNNING 可以 start step`);
  if (step.status !== "PENDING") throw new FlowError(`step ${stepId} 状态为 ${step.status}，只有 PENDING 可以 start`);
  const byId = stepMap(state);
  for (const dep of step.depends_on || []) {
    if (!byId.has(dep)) throw new FlowError(`step ${stepId} 依赖不存在的 step: ${dep}`);
    if (!depSatisfied(byId.get(dep).status)) {
      throw new FlowError(`step ${stepId} 的前置依赖 ${dep} 尚未完成 (status=${byId.get(dep).status})`);
    }
  }
  for (const other of state.steps || []) {
    if (other.id !== stepId && other.status === "RUNNING" && other.employee === step.employee) {
      throw new FlowError(`员工 ${step.employee} 正在运行 step ${other.id}，同一员工线程不能并发执行多个 step`);
    }
  }
  step.status = "RUNNING";
  step.attempt = (Number(step.attempt) || 0) + 1;
  step.dispatch_id = String(dispatchId || "").trim() || null;
  step.started_at = nowIso();
  step.finished_at = null;
  saveState(taskDir, state);
  return {
    task_id: state.task_id,
    task_status: state.status,
    step_id: step.id,
    step_status: step.status,
    employee: step.employee,
    attempt: step.attempt,
    dispatch_id: step.dispatch_id,
  };
}

export function flowFinish({ taskDir, step: stepId, result, summary, artifacts = [], failureClass = "", dispatchId = "" }) {
  const state = loadState(taskDir);
  const step = getStep(state, stepId);
  const cleanSummary = String(summary || "").trim();
  if (!cleanSummary) throw new FlowError("--summary 不能为空");
  if (!STEP_RESULTS.has(result)) throw new FlowError(`未知 result: ${result}`);
  if (state.approval?.pending) throw new FlowError("存在待审批事项，先 resolve-approval 再继续");

  if (result === "SKIP") {
    if (!["PENDING", "RUNNING"].includes(step.status)) {
      throw new FlowError(`只有 PENDING/RUNNING 的 step 可以 SKIP，当前 ${step.status}`);
    }
    if (state.status !== "RUNNING") throw new FlowError(`任务状态为 ${state.status}，只有 RUNNING 可以 SKIP step`);
  } else {
    if (step.status !== "RUNNING") throw new FlowError(`只有 RUNNING 的 step 可以 finish，当前 ${step.status}`);
    if (!["RUNNING", "WAITING_APPROVAL"].includes(state.status)) {
      throw new FlowError(`任务状态为 ${state.status}，不能 finish step`);
    }
  }
  const cleanDispatchId = String(dispatchId || "").trim();
  if (cleanDispatchId && step.dispatch_id && cleanDispatchId !== step.dispatch_id) {
    throw new FlowError(`step ${step.id} 的派发 ID 不匹配：当前 ${step.dispatch_id}，收到过期回传 ${cleanDispatchId}；拒绝记账`);
  }

  const cleanArtifacts = (Array.isArray(artifacts) ? artifacts : []).filter(Boolean);
  const cleanFailure = String(failureClass || "").trim() || null;
  const now = nowIso();
  let retried = false;

  if (result === "PASS") {
    step.status = "PASS";
    step.last_result = "PASS";
    step.summary = cleanSummary;
    step.artifacts = cleanArtifacts;
    step.failure_class = null;
    step.finished_at = now;
    refreshTaskStatus(state);
    if (state.status === "DONE") state.last_error = null;
    finishHistoryEntry(state, step, "PASS", cleanSummary, cleanArtifacts, null, now);
  } else if (result === "SKIP") {
    step.status = "SKIPPED";
    step.last_result = "SKIP";
    step.summary = cleanSummary;
    step.artifacts = cleanArtifacts;
    step.failure_class = null;
    step.finished_at = now;
    refreshTaskStatus(state);
    finishHistoryEntry(state, step, "SKIP", cleanSummary, cleanArtifacts, null, now);
  } else if (result === "BLOCKED") {
    step.status = "BLOCKED";
    step.last_result = "BLOCKED";
    step.summary = cleanSummary;
    step.artifacts = cleanArtifacts;
    step.failure_class = cleanFailure;
    step.finished_at = now;
    state.status = "BLOCKED";
    state.last_error = `step ${step.id} blocked: ${cleanSummary}`;
    finishHistoryEntry(state, step, "BLOCKED", cleanSummary, cleanArtifacts, cleanFailure, now);
  } else {
    step.last_result = "FAIL";
    step.summary = cleanSummary;
    step.artifacts = cleanArtifacts;
    step.failure_class = cleanFailure;
    step.finished_at = now;
    const retryCount = Number(step.retry_count) || 0;
    const maxRetries = Number(step.max_retries) || 0;
    if (retryCount < maxRetries) {
      step.retry_count = retryCount + 1;
      step.status = "PENDING";
      step.dispatch_id = null;
      retried = true;
      state.last_error = `step ${step.id} failed (will retry): ${cleanSummary}`;
      state.status = "RUNNING";
    } else {
      step.status = "BLOCKED";
      state.status = "BLOCKED";
      state.last_error = `step ${step.id} failed and exhausted retries: ${cleanSummary}`;
    }
    finishHistoryEntry(state, step, "FAIL", cleanSummary, cleanArtifacts, cleanFailure, now);
  }

  saveState(taskDir, state);
  return {
    task_id: state.task_id,
    task_status: state.status,
    step_id: step.id,
    step_status: step.status,
    attempt: step.attempt,
    retry_count: step.retry_count,
    max_retries: step.max_retries,
    retried,
    done: state.status === "DONE",
    next_ready: readySteps(state).map((s) => s.id),
    last_error: state.last_error,
  };
}

export function flowBlock({ taskDir, reason, step: stepId = "" }) {
  const state = loadState(taskDir);
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) throw new FlowError("--reason 不能为空");
  const now = nowIso();
  if (stepId) {
    const step = getStep(state, stepId);
    if (step.status === "RUNNING") {
      step.status = "BLOCKED";
      step.last_result = "BLOCKED";
      step.summary = cleanReason;
      step.finished_at = now;
      finishHistoryEntry(state, step, "BLOCKED", cleanReason, [], null, now);
    }
  }
  state.status = "BLOCKED";
  state.last_error = cleanReason;
  saveState(taskDir, state);
  return { task_id: state.task_id, task_status: state.status, last_error: state.last_error };
}

export function flowRequestApproval({ taskDir, step: stepId = "", reason }) {
  const state = loadState(taskDir);
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) throw new FlowError("--reason 不能为空");
  if (stepId) getStep(state, stepId);
  if (state.approval?.pending) throw new FlowError("已有待审批事项，不能重复 request-approval");
  if (state.status !== "RUNNING") {
    throw new FlowError(`只有 RUNNING 任务可以 request-approval，当前状态为 ${state.status}`);
  }
  state.approval = {
    pending: true,
    step: stepId || null,
    reason: cleanReason,
    requested_at: nowIso(),
    resolved_at: null,
    decision: null,
    note: null,
  };
  state.status = "WAITING_APPROVAL";
  state.last_error = cleanReason;
  saveState(taskDir, state);
  return { task_id: state.task_id, task_status: state.status, approval: state.approval };
}

export function flowResolveApproval({ taskDir, decision, note = "" }) {
  const state = loadState(taskDir);
  const approval = state.approval || {};
  if (!approval.pending) throw new FlowError("当前没有待审批事项");
  if (decision !== "approved" && decision !== "rejected") throw new FlowError(`未知 decision: ${decision}`);
  const now = nowIso();
  approval.pending = false;
  approval.resolved_at = now;
  approval.decision = decision;
  approval.note = String(note || "").trim() || null;
  state.approval = approval;
  if (decision === "approved") {
    state.last_error = null;
    state.status = allStepsComplete(state) ? "DONE" : "RUNNING";
  } else {
    state.status = "BLOCKED";
    state.last_error = `approval rejected: ${approval.reason}${approval.note ? ` (${approval.note})` : ""}`;
    if (approval.step) {
      const step = stepMap(state).get(approval.step);
      if (step && step.status === "RUNNING") {
        step.status = "BLOCKED";
        step.last_result = "BLOCKED";
        step.summary = state.last_error;
        step.finished_at = now;
        finishHistoryEntry(state, step, "BLOCKED", state.last_error, [], null, now);
      }
    }
  }
  saveState(taskDir, state);
  return { task_id: state.task_id, task_status: state.status, approval: state.approval };
}

export function flowReset({ taskDir, step: stepId, resetDependents = false, resetRetries = false }) {
  const state = loadState(taskDir);
  const rootStep = getStep(state, stepId);
  if (state.status === "INIT") throw new FlowError("任务尚未有计划，不能 reset step");
  const now = nowIso();
  const targetIds = [stepId];
  if (resetDependents) targetIds.push(...collectDependents(state.steps || [], stepId));
  const byId = stepMap(state);
  for (const id of targetIds) {
    const item = byId.get(id);
    item.status = "PENDING";
    item.last_result = null;
    item.summary = null;
    item.artifacts = [];
    item.failure_class = null;
    item.started_at = null;
    item.finished_at = null;
    item.dispatch_id = null;
    if (resetRetries && id === stepId) item.retry_count = 0;
    appendHistory(state, {
      step_id: id,
      employee: item.employee,
      attempt: Number(item.attempt) || 0,
      result: "RESET",
      failure_class: null,
      summary: `reset by orchestrator (${stepId})`,
      artifacts: [],
      retry_count: Number(item.retry_count) || 0,
      task_status: state.status,
      recorded_at: now,
    });
  }
  if (state.approval?.pending) state.status = "WAITING_APPROVAL";
  else {
    state.status = "RUNNING";
    state.last_error = null;
  }
  saveState(taskDir, state);
  return {
    task_id: state.task_id,
    task_status: state.status,
    reset_steps: targetIds,
    root_step: rootStep.id,
  };
}

export function flowStatus({ taskDir }) {
  const state = loadState(taskDir);
  const ready = state.status === "RUNNING" && !state.approval?.pending ? readySteps(state).map((s) => s.id) : [];
  return {
    task_id: state.task_id,
    task_status: state.status,
    request: state.request,
    state_version: state.state_version ?? 0,
    updated_at: state.updated_at,
    plan_version: state.plan_version,
    plan_employees: state.plan_employees || {},
    max_retries: state.max_retries,
    approval: state.approval,
    last_error: state.last_error,
    ready,
    steps: (state.steps || []).map((s) => ({
      id: s.id,
      title: s.title,
      employee: s.employee,
      depends_on: s.depends_on || [],
      status: s.status,
      attempt: s.attempt,
      retry_count: s.retry_count,
      max_retries: s.max_retries,
      summary: s.summary,
      artifacts: s.artifacts || [],
    })),
    history_count: (state.history || []).length,
  };
}

export function flowValidate({ taskDir }) {
  const state = loadState(taskDir);
  const errors = [];
  if (state.schema_version !== SCHEMA_VERSION) errors.push(`schema_version 应为 ${SCHEMA_VERSION}`);
  try { validateId(state.task_id, "task_id"); } catch (e) { errors.push(e.message); }
  if (!TASK_STATUSES.has(state.status)) errors.push(`非法 task status: ${JSON.stringify(state.status)}`);
  if (!isInt(state.max_retries) || state.max_retries < 0) errors.push("max_retries 必须是非负整数");
  const steps = Array.isArray(state.steps) ? state.steps : (errors.push("steps 必须是数组"), []);
  if (state.status !== "INIT" && !steps.length) errors.push("非 INIT 任务必须有至少一个 step");
  const seen = new Set();
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    const where = `steps[${i}]`;
    if (!s || typeof s !== "object") { errors.push(`${where} 必须是对象`); continue; }
    try { validateId(s.id, `${where}.id`); validateId(s.employee, `${where}.employee`); } catch (e) { errors.push(e.message); }
    if (seen.has(s.id)) errors.push(`step id 重复: ${s.id}`);
    seen.add(s.id);
    if (!STEP_STATUSES.has(s.status)) errors.push(`${where}.status 非法: ${JSON.stringify(s.status)}`);
  }
  if (!errors.length) {
    try { validateGraph(steps); } catch (e) { errors.push(e.message); }
  }
  if (state.approval?.pending && state.status !== "WAITING_APPROVAL") {
    errors.push("approval.pending=true 时 task status 必须为 WAITING_APPROVAL");
  }
  if (state.status === "WAITING_APPROVAL" && !state.approval?.pending) {
    errors.push("task status=WAITING_APPROVAL 时 approval.pending 必须为 true");
  }
  if (state.status === "DONE" && !allStepsComplete(state)) {
    errors.push("task status=DONE 要求全部 step 为 PASS 或 SKIPPED");
  }
  return { task_dir: taskDir, valid: errors.length === 0, errors };
}

export function flowCheckRegistry({ registryPath }) {
  const data = loadJsonFile(registryPath, "员工注册表");
  const errors = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { registry: registryPath, valid: false, errors: ["注册表顶层必须是对象"] };
  }
  if (![1, 2].includes(data.schema_version)) errors.push("schema_version 应为 1 或 2");
  if (!("updated_at" in data)) errors.push("缺少 updated_at");
  if (!data.employees || typeof data.employees !== "object" || Array.isArray(data.employees)) {
    errors.push("employees 必须是对象");
    return { registry: registryPath, valid: false, errors };
  }
  for (const [employeeId, entry] of Object.entries(data.employees)) {
    const where = `employees.${employeeId}`;
    try { validateId(employeeId, where); } catch (e) { errors.push(e.message); }
    if (!entry || typeof entry !== "object") { errors.push(`${where} 必须是对象`); continue; }
    for (const key of ["role", "role_file", "link", "status", "created_at", "last_used_at", "last_task_id"]) {
      if (!(key in entry)) errors.push(`${where} 缺少字段: ${key}`);
    }
    if (!("threadId" in entry) && !("thread_id" in entry)) errors.push(`${where} 缺少字段: threadId（或兼容字段 thread_id）`);
    if (!isNonEmptyStr(entry.role)) errors.push(`${where}.role 必须是非空字符串`);
    if (!isNonEmptyStr(entry.role_file)) errors.push(`${where}.role_file 必须是非空字符串`);
    if (!REGISTRY_STATUSES.has(entry.status)) errors.push(`${where}.status 非法: ${JSON.stringify(entry.status)}`);
    const tid = entry.threadId !== undefined ? entry.threadId : entry.thread_id;
    if (entry.status === "active" && !isNonEmptyStr(tid)) errors.push(`${where} status=active 时 threadId 必须非空`);
  }
  return { registry: registryPath, valid: errors.length === 0, errors };
}
