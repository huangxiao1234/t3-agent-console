import { readEventPage } from "./event-store.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONSOLE_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function validateTaskId(taskId) {
  if (typeof taskId !== "string" || !TASK_ID_RE.test(taskId)) {
    throw Object.assign(
      new Error("任务 ID 只能包含字母、数字、点、下划线和连字符，且以字母或数字开头"),
      { status: 400 },
    );
  }
  return taskId;
}

export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function taskDirOf(workspaceRoot, taskId) {
  validateTaskId(taskId);
  return path.join(workspaceRoot, ".agent-flow", taskId);
}

export function taskStatePath(workspaceRoot, taskId) {
  return path.join(taskDirOf(workspaceRoot, taskId), "STATE.json");
}

export function registryPathOf(workspaceRoot) {
  return path.join(workspaceRoot, ".agent-flow", "employees.json");
}

export function readJson(filePath, label = filePath) {
  if (!fs.existsSync(filePath)) {
    throw Object.assign(new Error(`${label} 不存在: ${filePath}`), { code: "ENOENT_FILE" });
  }
  const text = fs.readFileSync(filePath, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} 不是合法 JSON: ${error.message}`);
  }
}

export function writeJsonAtomic(filePath, data, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // best effort
  }
}

export function copyIfMissing(src, dest) {
  if (fs.existsSync(dest)) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return true;
}

export function ensureRegistryInitialized(workspaceRoot) {
  const template = path.join(CONSOLE_ROOT, "engine", "templates", "EMPLOYEES.json");
  const dest = registryPathOf(workspaceRoot);
  if (!fs.existsSync(dest)) {
    writeJsonAtomic(dest, readJson(template, "注册表模板"));
  }
  const reg = readJson(dest, "员工线程注册表");
  if (!reg.employees || typeof reg.employees !== "object" || Array.isArray(reg.employees)) {
    throw new Error("员工线程注册表格式非法：employees 必须是对象");
  }
  return reg;
}

export function saveRegistry(workspaceRoot, registry) {
  registry.schema_version = 2;
  registry.updated_at = nowIso();
  writeJsonAtomic(registryPathOf(workspaceRoot), registry, 0o644);
}

export function listTaskIds(workspaceRoot) {
  const root = path.join(workspaceRoot, ".agent-flow");
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((ent) => ent.isDirectory() && ent.name !== "templates" && !ent.name.startsWith("."))
    .map((ent) => ent.name)
    .filter((name) => TASK_ID_RE.test(name) && fs.existsSync(path.join(root, name, "STATE.json")));
}

export function summarizeState(taskId, state) {
  const steps = Array.isArray(state.steps) ? state.steps : [];
  const counts = { total: steps.length, pass: 0, running: 0, pending: 0, blocked: 0, skipped: 0 };
  for (const step of steps) {
    const s = step.status || "PENDING";
    if (s === "PASS") counts.pass += 1;
    else if (s === "RUNNING") counts.running += 1;
    else if (s === "BLOCKED") counts.blocked += 1;
    else if (s === "SKIPPED") counts.skipped += 1;
    else counts.pending += 1;
  }
  const doneSteps = counts.pass + counts.skipped;
  const progress = counts.total ? Math.round((doneSteps / counts.total) * 100) : 0;
  return {
    id: taskId,
    task_id: state.task_id || taskId,
    request: state.request || "",
    status: state.status || "INIT",
    plan_version: state.plan_version || 0,
    max_retries: state.max_retries ?? 3,
    approval: state.approval || { pending: false },
    last_error: state.last_error || null,
    created_at: state.created_at || null,
    updated_at: state.updated_at || null,
    progress,
    counts,
    steps: steps.map((s) => ({
      id: s.id,
      title: s.title,
      employee: s.employee,
      depends_on: s.depends_on || [],
      status: s.status,
      attempt: s.attempt || 0,
      retry_count: s.retry_count || 0,
      max_retries: s.max_retries ?? 0,
      summary: s.summary || null,
      artifacts: s.artifacts || [],
    })),
  };
}

export function resolveInsideWorkspace(workspaceRoot, inputPath) {
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw new Error("路径不能为空");
  }
  const root = path.resolve(workspaceRoot);
  const resolved = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(root, inputPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw Object.assign(new Error("路径必须位于当前工作区内"), {
      code: "OUTSIDE_WORKSPACE",
      status: 403,
    });
  }
  return resolved;
}

export function relativeToWorkspace(workspaceRoot, filePath) {
  const root = path.resolve(workspaceRoot);
  const resolved = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(root, filePath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return filePath;
  return path.relative(root, resolved).split(path.sep).join("/");
}

export function checkWorkspaceWritable(workspaceRoot, options = {}) {
  const create = options.create !== false;
  const root = path.resolve(workspaceRoot);
  const result = {
    workspaceRoot: root,
    ok: true,
    writableWorkspace: false,
    writableAgentFlow: false,
    error: null,
  };
  try {
    if (!create) {
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
        throw Object.assign(new Error(`工作区目录不存在: ${root}`), { code: "ENOENT" });
      }
      fs.accessSync(root, fs.constants.W_OK);
      result.writableWorkspace = true;
      const agentFlowDir = path.join(root, ".agent-flow");
      if (fs.existsSync(agentFlowDir)) {
        fs.accessSync(agentFlowDir, fs.constants.W_OK);
        result.writableAgentFlow = true;
      } else {
        result.writableAgentFlow = true;
      }
      return result;
    }
    fs.mkdirSync(root, { recursive: true });
    fs.accessSync(root, fs.constants.W_OK);
    result.writableWorkspace = true;
    const agentFlowDir = path.join(root, ".agent-flow");
    fs.mkdirSync(agentFlowDir, { recursive: true });
    fs.accessSync(agentFlowDir, fs.constants.W_OK);
    const probe = path.join(agentFlowDir, `.write-probe-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, "ok", "utf8");
    fs.rmSync(probe, { force: true });
    result.writableAgentFlow = true;
  } catch (error) {
    result.ok = false;
    result.error = `${error.code || "ERROR"}: ${error.message}`;
  }
  return result;
}

export function bootstrapWorkspace(workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  fs.mkdirSync(root, { recursive: true });
  const created = [];
  const templatesDir = path.join(root, ".agent-flow", "templates");
  fs.mkdirSync(templatesDir, { recursive: true });
  const engineTemplates = path.join(CONSOLE_ROOT, "engine", "templates");
  for (const name of fs.readdirSync(engineTemplates)) {
    if (copyIfMissing(path.join(engineTemplates, name), path.join(templatesDir, name))) {
      created.push(path.posix.join(".agent-flow/templates", name));
    }
  }
  const gitignorePath = path.join(root, ".agent-flow", ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(
      gitignorePath,
      "# Ignore runtime task directories and registry; keep templates only\n*\n!.gitignore\n!templates/\n!templates/**\n",
      "utf8",
    );
    created.push(".agent-flow/.gitignore");
  }
  const rolesDir = path.join(root, ".agents", "roles");
  fs.mkdirSync(rolesDir, { recursive: true });
  const assetsRoles = path.join(CONSOLE_ROOT, "assets", "roles");
  for (const name of fs.readdirSync(assetsRoles)) {
    if (copyIfMissing(path.join(assetsRoles, name), path.join(rolesDir, name))) {
      created.push(path.posix.join(".agents/roles", name));
    }
  }
  if (!fs.existsSync(registryPathOf(root))) {
    ensureRegistryInitialized(root);
    created.push(".agent-flow/employees.json");
  }
  return { workspaceRoot: root, created };
}

export function readEvents(workspaceRoot, taskId, limit = 200) {
  return readEventsIncremental(workspaceRoot, taskId, { tail: true, limit }).events;
}

export function readEventsIncremental(workspaceRoot, taskId, options = {}) {
  return readEventPage(path.join(taskDirOf(workspaceRoot, taskId), "console-events.jsonl"), options);
}

export function appendEvent(workspaceRoot, taskId, level, message, data = {}) {
  const dir = taskDirOf(workspaceRoot, taskId);
  fs.mkdirSync(dir, { recursive: true });
  const event = { ts: nowIso(), level, message, ...data };
  fs.appendFileSync(path.join(dir, "console-events.jsonl"), `${JSON.stringify(event)}\n`, "utf8");
  return event;
}
