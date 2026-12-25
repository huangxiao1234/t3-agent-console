#!/usr/bin/env node
import { activeRunOwner } from "./lib/fs-lock.mjs";
import { createTaskQueries } from "./lib/task-queries.mjs";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createConfigStore } from "./lib/config.mjs";
import { createEngine, EngineError } from "./lib/engine.mjs";
import { T3Bridge } from "./lib/t3-bridge.mjs";
import { T3CliBridge } from "./lib/t3-cli-bridge.mjs";
import { MockBridge } from "./lib/mock-bridge.mjs";
import { createTaskRunner } from "./lib/runner.mjs";
import { createEmployeeRegistry } from "./lib/employee-registry.mjs";
import {
  checkResumeOwnership,
  clearApprovalResume,
  readApprovalResume,
  writeApprovalResume,
} from "./lib/dispatch-state.mjs";
import { listRoleFiles, loadTemplates } from "./lib/templates.mjs";
import { buildPreflightReport, previewPlanInjection } from "./lib/preflight.mjs";
import {
  CONSOLE_ROOT,
  appendEvent,
  bootstrapWorkspace,
  checkWorkspaceWritable,
  ensureRegistryInitialized,
  nowIso,
  readEventsIncremental,
  readJson,
  registryPathOf,
  relativeToWorkspace,
  resolveInsideWorkspace,
  taskDirOf,
  taskStatePath,
  validateTaskId,
  writeJsonAtomic,
} from "./lib/workspace.mjs";

const VERSION = "1.0.0";
const PUBLIC_DIR = path.join(CONSOLE_ROOT, "public");

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.details = details;
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".md": "text/markdown; charset=utf-8",
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, "请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, "请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function replaceTaskId(value, taskId) {
  if (typeof value === "string") return value.split("<task_id>").join(taskId);
  if (Array.isArray(value)) return value.map((v) => replaceTaskId(v, taskId));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = key === "employees" ? val : replaceTaskId(val, taskId);
    }
    return out;
  }
  return value;
}

function autoTaskId() {
  const d = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  const date = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${date}-task-${time}`;
}

export function createConsoleServer(options = {}) {
  const configStore =
    options.configStore ||
    createConfigStore({ dataDir: options.dataDir, env: options.env || process.env });
  const engine = options.engine || createEngine();
  const employeeRegistry = createEmployeeRegistry();
  const mockBridge =
    options.mockBridge || new MockBridge({ delayMs: options.mockDelayMs ?? 300 });
  const t3BridgeFactory =
    options.t3BridgeFactory ||
    (({ transport, endpoint, authorization, config }) =>
      transport === "cli" || transport === "workflow"
        ? new T3CliBridge({
            transport,
            projectId: config.projectId,
            workspaceRoot: config.workspaceRoot,
            environmentId: config.environmentId,
            baseDir: config.t3BaseDir,
            provider: config.t3Provider,
            model: config.t3Model,
            workflowName: config.workflowName,
            waitTimeoutMs: config.waitTimeoutMs,
            env: options.env || process.env,
          })
        : new T3Bridge({
            endpoint,
            authorization,
            fetchImpl: options.fetchImpl,
            projectId: config.projectId,
            environmentId: config.environmentId,
          }));
  let cachedT3Bridge = null;
  let cachedT3Key = "";

  function invalidateBridgeCache() {
    cachedT3Bridge = null;
    cachedT3Key = "";
  }

  function getBridge(mode) {
    if (mode === "mock") return mockBridge;
    const config = configStore.load();
    const conn = configStore.effectiveConnection(config);
    if (conn.transport === "mcp" && !conn.configured) {
      throw new HttpError(
        400,
        "T3 Code MCP 未配置：请从具备 T3 Code 环境变量的终端启动控制台，或在“连接设置”中填写 MCP Token",
      );
    }
    if ((conn.transport === "cli" || conn.transport === "workflow") && !conn.configured) {
      throw new HttpError(
        400,
        "官方 T3 CLI 通道需要配置 projectId 或有效的工作区目录",
      );
    }
    const key = [
      conn.transport,
      conn.endpoint,
      conn.authorization,
      config.projectId,
      config.workspaceRoot,
      config.environmentId,
      config.t3BaseDir,
      config.t3Provider,
      config.t3Model,
      config.workflowName,
      config.waitTimeoutMs,
    ].join("|");
    if (!cachedT3Bridge || cachedT3Key !== key) {
      cachedT3Bridge = t3BridgeFactory({ ...conn, config });
      cachedT3Key = key;
    }
    return cachedT3Bridge;
  }

  async function notifyBossOnTaskEvent({ event, taskId, workspaceRoot, taskDir, state, bridge }) {
    const config = configStore.load();
    const bossThreadId = String(config.bossThreadId || "").trim();
    if (!bossThreadId || typeof bridge?.notifyThread !== "function") return;
    const markerKey = [
      event,
      state?.state_version ?? "",
      state?.approval?.requested_at || "",
      state?.last_error || "",
    ].join("|");
    const markerPath = path.join(taskDir, "boss-notified.json");
    if (fs.existsSync(markerPath)) {
      try {
        const prev = readJson(markerPath, "boss-notified.json");
        if (prev?.key === markerKey && prev?.boss_thread_id === bossThreadId) return;
      } catch {
        // ignore corrupt marker and re-send
      }
    }
    const steps = Array.isArray(state?.steps) ? state.steps : [];
    const passed = steps.filter((s) => s.status === "PASS").length;
    const artifacts = [];
    for (const s of steps) {
      for (const a of Array.isArray(s.artifacts) ? s.artifacts : []) {
        if (a && a !== "NONE" && !artifacts.includes(a)) artifacts.push(a);
      }
    }
    const title =
      event === "DONE"
        ? "任务已完成"
        : event === "WAITING_APPROVAL"
          ? "任务等待人工审批"
          : "任务已阻塞";
    const lines = [
      `[Agent Console 通知] ${title}`,
      `- task_id: ${taskId}`,
      `- status: ${event}（PASS ${passed}/${steps.length}）`,
    ];
    if (state?.request) lines.push(`- 需求: ${String(state.request).slice(0, 160)}`);
    if (event === "WAITING_APPROVAL" && state?.approval?.reason) {
      lines.push(`- 审批原因: ${String(state.approval.reason).slice(0, 240)}`);
    }
    if (event === "BLOCKED" && state?.last_error) {
      lines.push(`- 原因: ${String(state.last_error).slice(0, 240)}`);
    }
    if (artifacts.length) lines.push(`- 产物: ${artifacts.slice(0, 8).join("；")}`);
    const sent = await bridge.notifyThread({
      threadId: bossThreadId,
      message: lines.join("\n"),
    });
    writeJsonAtomic(markerPath, {
      key: markerKey,
      event,
      task_id: taskId,
      boss_thread_id: bossThreadId,
      run_id: sent?.runId || null,
      sent_at: nowIso(),
    });
    appendEvent(workspaceRoot, taskId, "info", `已通知老板线程 ${bossThreadId}（${event}）`, {
      bossThreadId,
      event,
      runId: sent?.runId || null,
    });
  }

  const runner = createTaskRunner({
    engine,
    getConfig: () => configStore.load(),
    getBridge: (mode) => getBridge(mode),
    onTaskNotify: notifyBossOnTaskEvent,
  });
  function workspaceRoot() {
    return configStore.load().workspaceRoot;
  }

  function requireTask(taskId) {
    validateTaskId(taskId);
    const root = workspaceRoot();
    const statePath = taskStatePath(root, taskId);
    if (!fs.existsSync(statePath)) throw new HttpError(404, `任务不存在: ${taskId}`);
    return { root, taskDir: taskDirOf(root, taskId), statePath, state: readJson(statePath, "STATE.json") };
  }

  const { taskDetail, listTasks } = createTaskQueries({ engine, runner, requireTask, workspaceRoot });

  async function createTask(body) {
    const config = configStore.load();
    const root = config.workspaceRoot;
    const workspaceCheck = checkWorkspaceWritable(root);
    if (!workspaceCheck.ok) {
      throw new HttpError(503, `工作区不可写（${root}）：${workspaceCheck.error}`);
    }
    let taskId = body.taskId ? validateTaskId(String(body.taskId).trim()) : autoTaskId();
    while (fs.existsSync(taskDirOf(root, taskId))) taskId = autoTaskId();
    const request = String(body.request || "").trim();
    if (!request) throw new HttpError(400, "需求描述不能为空");
    if (!body.plan || typeof body.plan !== "object") throw new HttpError(400, "缺少计划 plan");
    const maxRetries = body.maxRetries === undefined ? 3 : Number(body.maxRetries);
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new HttpError(400, "maxRetries 必须是非负整数");
    }
    const plan = replaceTaskId(body.plan, taskId);
    const taskDir = taskDirOf(root, taskId);
    try {
      fs.mkdirSync(taskDir, { recursive: true });
    } catch (error) {
      if (["EPERM", "EACCES", "EROFS"].includes(error.code)) {
        throw new HttpError(503, `工作区不可写（${root}）：${error.message}`);
      }
      throw error;
    }
    const planPath = path.join(taskDir, "plan.json");
    writeJsonAtomic(planPath, plan);
    try {
      await engine.init(root, { taskDir, taskId, request, planPath, maxRetries });
    } catch (error) {
      fs.rmSync(taskDir, { recursive: true, force: true });
      throw error;
    }
    appendEvent(root, taskId, "info", `任务已创建（${taskId}），计划包含 ${Array.isArray(plan.steps) ? plan.steps.length : 0} 个步骤`);
    let warning = null;
    let autoRunStarted = false;
    if (body.autoRun) {
      try {
        if (config.mode === "t3") getBridge("t3");
        const startResult = runner.start(taskId);
        autoRunStarted = Boolean(startResult.started);
        if (!startResult.started && startResult.alreadyRunning) {
          warning = "任务已在另一个控制台进程/运行租约中运行；本次未重复启动";
          appendEvent(root, taskId, "warn", warning, { owner: startResult.owner || null });
        }
      } catch (error) {
        warning = error.message;
        appendEvent(root, taskId, "warn", `自动启动跳过: ${error.message}`);
      }
    }
    const detail = await taskDetail(taskId);
    return { ...detail, autoRunStarted, warning: warning || detail.warning };
  }

  async function approveTask(taskId, body) {
    const decision = body.decision;
    if (decision !== "approved" && decision !== "rejected") {
      throw new HttpError(400, "decision 必须是 approved 或 rejected");
    }
    const note = String(body.note || "").trim();
    const { root, taskDir, state } = requireTask(taskId);
    if (!state.approval?.pending) throw new HttpError(400, "当前没有待审批事项");
    const approval = state.approval;
    const config = configStore.load();
    const step = approval.step
      ? (state.steps || []).find((s) => s.id === approval.step)
      : null;

    let pendingResume = null;
    if (decision === "approved" && step && step.status === "RUNNING") {
      if (config.mode === "t3") getBridge("t3");
      const registry = ensureRegistryInitialized(root);
      const ownership = checkResumeOwnership({
        taskId,
        taskDir,
        step,
        registryEntry: registry.employees[step.employee],
      });
      if (!ownership.ok) {
        throw new HttpError(
          409,
          `无法批准并继续：${ownership.reason}。请先核对员工线程，或拒绝该审批后重置步骤`,
        );
      }
      pendingResume = writeApprovalResume(taskDir, {
        decision_id: randomUUID(),
        task_id: taskId,
        step_id: step.id,
        employee: step.employee,
        attempt: step.attempt,
        dispatch_id: ownership.dispatch.dispatch_id || null,
        thread_id: ownership.threadId,
        note,
        approved_at: nowIso(),
        status: "pending",
      });
    }

    try {
      await engine.resolveApproval(root, taskDir, { decision, note });
    } catch (error) {
      if (pendingResume) clearApprovalResume(taskDir);
      throw new HttpError(400, error.message);
    }
    appendEvent(
      root,
      taskId,
      decision === "approved" ? "success" : "warn",
      `审批已${decision === "approved" ? "批准" : "拒绝"}${approval.step ? `（步骤 ${approval.step}）` : ""}${note ? `：${note}` : ""}`,
      { decision, note, stepId: approval.step || null },
    );

    if (decision === "rejected") {
      clearApprovalResume(taskDir);
      const detail = await taskDetail(taskId);
      return { ok: true, decision, resumed: false, task: detail.task, warning: null };
    }

    let resumed = false;
    let warning = null;
    const updated = readJson(taskStatePath(root, taskId), "STATE.json");
    try {
      if (updated.status === "RUNNING") {
        if (runner.isRunning(taskId)) await runner.waitForIdle(taskId);
        const startResult = runner.start(taskId);
        resumed = Boolean(startResult.started || startResult.alreadyRunning);
      }
    } catch (error) {
      warning = `审批已批准，但自动推进启动失败: ${error.message}`;
      appendEvent(root, taskId, "error", warning, { stepId: approval.step || null });
    }
    const detail = await taskDetail(taskId);
    return {
      ok: true,
      decision,
      resumed,
      warning,
      pending_resume: detail.pending_resume,
      task: detail.task,
    };
  }

  async function resetTask(taskId, body) {
    const step = String(body.step || "").trim();
    if (!step) throw new HttpError(400, "必须提供要重置的 step");
    const { root, taskDir } = requireTask(taskId);
    try {
      const res = await engine.reset(root, taskDir, {
        step,
        resetDependents: Boolean(body.resetDependents),
        resetRetries: Boolean(body.resetRetries),
      });
      appendEvent(
        root,
        taskId,
        "warn",
        `已重置步骤: ${(res.reset_steps || [step]).join(", ")}${body.resetRetries ? "（根步骤重试计数归零）" : ""}`,
        {
          stepId: step,
          resetSteps: res.reset_steps || [step],
          resetRetries: Boolean(body.resetRetries),
        },
      );
      const pending = readApprovalResume(taskDir);
      if (pending && (pending.step_id === step || body.resetDependents || (res.reset_steps || []).includes(pending.step_id))) {
        clearApprovalResume(taskDir);
      }
    } catch (error) {
      throw new HttpError(400, error.message);
    }
    return taskDetail(taskId);
  }

  async function replacePlan(taskId, body) {
    if (!body.plan || typeof body.plan !== "object") throw new HttpError(400, "缺少计划 plan");
    const { root, taskDir } = requireTask(taskId);
    const plan = replaceTaskId(body.plan, taskId);
    const planPath = path.join(taskDir, `plan.v${Date.now()}.json`);
    writeJsonAtomic(planPath, plan);
    try {
      await engine.plan(root, taskDir, planPath, true);
      appendEvent(root, taskId, "info", "计划已替换（未变化步骤保留进度）");
    } catch (error) {
      throw new HttpError(400, error.message);
    }
    return taskDetail(taskId);
  }

  function readFilePreview(workspaceRootValue, requestedPath) {
    const abs = resolveInsideWorkspace(workspaceRootValue, requestedPath);
    if (!fs.existsSync(abs)) throw new HttpError(404, `文件不存在: ${requestedPath}`);
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(abs, { withFileTypes: true }).slice(0, 200).map((e) => ({
        name: e.name,
        type: e.isDirectory() ? "directory" : "file",
      }));
      return {
        path: relativeToWorkspace(workspaceRootValue, abs),
        directory: true,
        entries,
        size: 0,
        truncated: false,
        content: "",
      };
    }
    const maxBytes = 262144;
    const truncated = stat.size > maxBytes;
    const fd = fs.openSync(abs, "r");
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, maxBytes));
      fs.readSync(fd, buffer, 0, buffer.length, 0);
      const binary = buffer.includes(0);
      return {
        path: relativeToWorkspace(workspaceRootValue, abs),
        directory: false,
        size: stat.size,
        truncated,
        binary,
        content: binary ? "(二进制文件，无法预览)" : buffer.toString("utf8"),
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  async function handleApi(req, res, url) {
    const method = req.method || "GET";
    const pathname = url.pathname;
    const config = configStore.load();
    const root = config.workspaceRoot;

    if (method === "GET" && pathname === "/api/health") {
      const workspaceCheck = checkWorkspaceWritable(root);
      return sendJson(res, 200, {
        ok: true,
        name: "t3-agent-console",
        version: VERSION,
        time: nowIso(),
        running: runner.listRunning(),
        workspaceWritable: workspaceCheck.ok,
        workspaceWriteError: workspaceCheck.error,
        config: configStore.publicView(config),
      });
    }
    if (method === "GET" && pathname === "/api/config") {
      return sendJson(res, 200, configStore.publicView(config));
    }
    if (method === "PUT" && pathname === "/api/config") {
      const body = await readBody(req);
      if (body.workspaceRoot !== undefined) {
        if (typeof body.workspaceRoot !== "string" || !body.workspaceRoot.trim()) {
          throw new HttpError(400, "workspaceRoot 不能为空");
        }
        const target = path.resolve(body.workspaceRoot.trim());
        if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) {
          throw new HttpError(400, "workspaceRoot 必须是目录");
        }
        fs.mkdirSync(target, { recursive: true });
      }
      configStore.save(body);
      invalidateBridgeCache();
      return sendJson(res, 200, configStore.publicView(configStore.load()));
    }
    if (method === "POST" && pathname === "/api/t3/test") {
      const fresh = configStore.load();
      const conn = configStore.effectiveConnection(fresh);
      if (conn.transport === "mcp" && !conn.configured) {
        throw new HttpError(400, "未配置 T3 Code MCP Token；请填写 Token 或从 T3 Code 环境启动控制台");
      }
      if ((conn.transport === "cli" || conn.transport === "workflow") && !conn.configured) {
        throw new HttpError(400, "官方 T3 CLI 通道需要配置 projectId 或有效的工作区目录");
      }
      try {
        const bridge = t3BridgeFactory({ ...conn, config: fresh });
        const info = await bridge.testConnection();
        return sendJson(res, 200, info);
      } catch (error) {
        throw new HttpError(502, `T3 Code 连接测试失败: ${error.message}`);
      }
    }
    if (method === "GET" && pathname === "/api/preflight") {
      return sendJson(
        res,
        200,
        buildPreflightReport({
          workspaceRoot: root,
          config,
          publicConfig: configStore.publicView(config),
          env: process.env,
        }),
      );
    }
    if (method === "POST" && pathname === "/api/plan/preview") {
      const body = await readBody(req);
      if (!body.plan || typeof body.plan !== "object") {
        throw new HttpError(400, "缺少计划 plan");
      }
      return sendJson(
        res,
        200,
        previewPlanInjection({
          mode: config.mode,
          workspaceRoot: root,
          request: String(body.request || ""),
          plan: body.plan,
        }),
      );
    }
    if (method === "GET" && pathname === "/api/templates") {
      const data = loadTemplates(root);
      const roles = listRoleFiles(root);
      return sendJson(res, 200, { ...data, roles });
    }
    if (method === "GET" && pathname === "/api/employees") {
      const regPath = registryPathOf(root);
      if (!fs.existsSync(regPath)) {
        return sendJson(res, 200, {
          initialized: false,
          workspaceRoot: root,
          registryPath: ".agent-flow/employees.json",
          employees: [],
          validation: { valid: true, errors: [] },
        });
      }
      let registry;
      try {
        registry = readJson(regPath, "员工线程注册表");
      } catch (error) {
        return sendJson(res, 200, {
          initialized: true,
          workspaceRoot: root,
          registryPath: ".agent-flow/employees.json",
          employees: [],
          validation: { valid: false, errors: [error.message] },
        });
      }
      let validation = { valid: true, errors: [] };
      try {
        validation = await engine.checkRegistry(root, regPath);
      } catch (error) {
        validation = { valid: false, errors: [error.message] };
      }
      const employees = Object.entries(registry.employees || {}).map(([employeeId, raw]) => {
        const entry = raw && typeof raw === "object" ? raw : {};
        return {
          employee_id: employeeId,
          role: entry.role || employeeId,
          role_file: entry.role_file || "",
          threadId: entry.threadId || entry.thread_id || null,
          link: entry.link || null,
          status: entry.status || "uninitialized",
          created_at: entry.created_at || null,
          last_used_at: entry.last_used_at || null,
          last_task_id: entry.last_task_id || null,
          knowledge_mode: entry.knowledge_mode || "auto",
          knowledge_dirs: Array.isArray(entry.knowledge_dirs) ? entry.knowledge_dirs : [],
          environmentId: entry.environmentId || "",
          run_count: Number(entry.run_count) || 0,
          archived_threads: Array.isArray(entry.archived_threads) ? entry.archived_threads : [],
        };
      });
      return sendJson(res, 200, {
        initialized: true,
        workspaceRoot: root,
        registryPath: ".agent-flow/employees.json",
        updated_at: registry.updated_at || null,
        employees,
        validation: { valid: Boolean(validation.valid), errors: validation.errors || [] },
      });
    }
    if (method === "POST" && pathname === "/api/employees/bind") {
      const body = await readBody(req);
      try {
        const entry = await employeeRegistry.bindEmployeeThread(root, body.employeeId || body.employee_id, {
          threadId: body.threadId || body.thread_id,
          role: body.role || "",
          roleFile: body.roleFile || body.role_file || "",
          link: body.link || null,
          force: Boolean(body.force),
          knowledgeMode: body.knowledgeMode ?? body.knowledge_mode,
          knowledgeDirs: body.knowledgeDirs ?? body.knowledge_dirs,
          environmentId: body.environmentId ?? body.environment_id,
        });
        return sendJson(res, 200, { ok: true, workspaceRoot: root, employee: entry });
      } catch (error) {
        const status = /已绑定活跃线程/.test(error.message) ? 409 : 400;
        throw new HttpError(status, error.message);
      }
    }
    if (method === "POST" && pathname === "/api/employees/rotate") {
      const body = await readBody(req);
      try {
        const entry = await employeeRegistry.rotateEmployee(root, body.employeeId || body.employee_id, {
          reason: body.reason || "manual",
        });
        return sendJson(res, 200, { ok: true, workspaceRoot: root, employee: entry });
      } catch (error) {
        const status = /不存在/.test(error.message) ? 404 : 400;
        throw new HttpError(status, error.message);
      }
    }
    if (method === "POST" && pathname === "/api/employees/retire") {
      const body = await readBody(req);
      try {
        const entry = await employeeRegistry.retireEmployee(root, body.employeeId || body.employee_id);
        return sendJson(res, 200, { ok: true, workspaceRoot: root, employee: entry });
      } catch (error) {
        const status = /不存在/.test(error.message) ? 404 : 400;
        throw new HttpError(status, error.message);
      }
    }
    if (method === "POST" && pathname === "/api/workspace/bootstrap") {
      const body = await readBody(req);
      let targetRoot = root;
      if (typeof body.workspaceRoot === "string" && body.workspaceRoot.trim()) {
        targetRoot = path.resolve(body.workspaceRoot.trim());
        if (fs.existsSync(targetRoot) && !fs.statSync(targetRoot).isDirectory()) {
          throw new HttpError(400, "workspaceRoot 必须是目录");
        }
      }
      const result = bootstrapWorkspace(targetRoot);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (method === "GET" && pathname === "/api/tasks") {
      return sendJson(res, 200, { workspaceRoot: root, tasks: await listTasks() });
    }
    if (method === "POST" && pathname === "/api/tasks") {
      const body = await readBody(req);
      try {
        const detail = await createTask(body);
        return sendJson(res, 201, detail);
      } catch (error) {
        if (error instanceof EngineError) throw new HttpError(400, error.message);
        throw error;
      }
    }
    if (method === "GET" && pathname === "/api/file") {
      const target = url.searchParams.get("path") || "";
      const preview = readFilePreview(root, target);
      return sendJson(res, 200, preview);
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(run|stop|approve|reset|plan|events))?$/);
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      const action = taskMatch[2] || "";
      validateTaskId(taskId);
      if (method === "GET" && !action) {
        const includeEventsParam = url.searchParams.get("includeEvents");
        const includeEvents = includeEventsParam !== "0" && includeEventsParam !== "false";
        return sendJson(res, 200, await taskDetail(taskId, { includeEvents }));
      }
      if (method === "GET" && action === "events") {
        const { root } = requireTask(taskId);
        const offsetParam = url.searchParams.get("offset");
        if (offsetParam !== null) {
          const offset = Number(offsetParam);
          const limit = Number(url.searchParams.get("limit") || 200);
          return sendJson(
            res,
            200,
            readEventsIncremental(root, taskId, { offset, limit, fileId: url.searchParams.get("fileId") }),
          );
        }
        return sendJson(res, 200, readEventsIncremental(root, taskId, { tail: true, limit: 250 }));
      }
      if (method === "POST" && action === "run") {
        requireTask(taskId);
        const fresh = configStore.load();
        if (fresh.mode === "t3") getBridge("t3");
        const started = runner.start(taskId);
        return sendJson(res, 200, {
          ok: true,
          ...started,
          running: runner.isRunning(taskId) || Boolean(started.alreadyRunning),
        });
      }
      if (method === "POST" && action === "stop") {
        requireTask(taskId);
        if (!runner.isRunning(taskId) && activeRunOwner(root, taskId)) {
          throw new HttpError(409, "任务由其他进程运行，请在启动任务的控制台停止");
        }
        const stopped = runner.stop(taskId);
        return sendJson(res, 200, { ok: true, stopped, running: runner.isRunning(taskId) || Boolean(activeRunOwner(root, taskId)) });
      }
      if (method === "POST" && action === "approve") {
        const body = await readBody(req);
        const result = await approveTask(taskId, body);
        return sendJson(res, 200, result);
      }
      if (method === "POST" && action === "reset") {
        const body = await readBody(req);
        const detail = await resetTask(taskId, body);
        return sendJson(res, 200, detail);
      }
      if (method === "PUT" && action === "plan") {
        const body = await readBody(req);
        const detail = await replacePlan(taskId, body);
        return sendJson(res, 200, detail);
      }
      throw new HttpError(405, `不支持的请求: ${method} ${pathname}`);
    }
    throw new HttpError(404, `API 不存在: ${method} ${pathname}`);
  }

  function serveStatic(req, res, url) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }
    let relPath = decodeURIComponent(url.pathname);
    if (relPath === "/") relPath = "/index.html";
    const requested = path.resolve(PUBLIC_DIR, `.${relPath}`);
    let filePath = requested;
    if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      // SPA fallback for hash routes or unknown non-API paths
      filePath = path.join(PUBLIC_DIR, "index.html");
    }
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": data.length,
      "Cache-Control": "no-cache",
    });
    res.end(req.method === "HEAD" ? undefined : data);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    try {
      if (url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url);
      } else {
        serveStatic(req, res, url);
      }
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      let status = 500;
      let message = error.message || "服务器内部错误";
      if (error instanceof HttpError) status = error.status;
      else if (error instanceof EngineError) status = 400;
      else if (error.code === "ENOENT_FILE") status = 404;
      else if (error.code === "OUTSIDE_WORKSPACE") status = 403;
      else if (Number.isInteger(error.status)) status = error.status;
      if (status >= 500) console.error("[console] error:", error);
      sendJson(res, status, {
        error: message,
        ...(error.details ? { details: error.details } : {}),
      });
    }
  });

  return {
    server,
    configStore,
    engine,
    runner,
    mockBridge,
    getBridge,
    invalidateBridgeCache,
    listen(port = 4173, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const port = Number(process.env.PORT || 4173);
  const host = process.env.HOST || "127.0.0.1";
  const app = createConsoleServer();
  app
    .listen(port, host)
    .then(() => {
      const config = app.configStore.publicView();
      console.log(`\n  T3 Agent Console v${VERSION}`);
      console.log(`  ➜ 本地地址:   http://${host === "0.0.0.0" ? "localhost" : host}:${port}`);
      const workspaceCheck = checkWorkspaceWritable(config.workspaceRoot);
      console.log(`  ➜ 工作区:     ${config.workspaceRoot}${workspaceCheck.ok ? "" : `  ⚠️ 不可写：${workspaceCheck.error}`}`);
      if (!workspaceCheck.ok) {
        console.log("     警告：当前进程无法写入工作区目录，创建任务/保存状态会失败；请检查目录权限、沙箱或 AGENT_FLOW_WORKSPACE。");
      }
      console.log(`  ➜ 执行模式:   ${config.mode === "mock" ? "本地演示模拟 (mock)" : "T3 Code 真实线程 (t3)"}`);
      console.log(
        `  ➜ T3 连接:    ${
          config.mode === "mock"
            ? "演示模式跳过（当前 mock）"
            : config.t3.configured
              ? `已配置（${config.t3.tokenSource}）`
              : "未配置（可在界面设置、切换 CLI 通道或从 T3 Code 环境启动）"
        }`,
      );
      if (config.mode === "t3" && !config.t3.configured) {
        console.log("     提示：未检测到 T3 Code MCP Token，可在控制台设置中切换演示模式、官方 CLI 通道或填写 Token。\n");
      } else {
        console.log("");
      }
    })
    .catch((error) => {
      console.error(`启动失败: ${error.message}`);
      process.exit(1);
    });
  const shutdown = () => {
    app.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

export { HttpError };
