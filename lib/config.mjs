import fs from "node:fs";
import path from "node:path";
import { CONSOLE_ROOT, readJson, writeJsonAtomic } from "./workspace.mjs";

const DEFAULT_ENDPOINT = "http://127.0.0.1:3773/mcp";
const T3_TRANSPORTS = new Set(["mcp", "cli", "workflow"]);

function normalizeTransport(value) {
  const normalized = String(value || "cli").trim().toLowerCase();
  return T3_TRANSPORTS.has(normalized) ? normalized : "cli";
}

function normalizeBearer(value) {
  if (!value) return "";
  const trimmed = String(value).trim();
  if (!trimmed) return "";
  return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "Bearer ") : `Bearer ${trimmed}`;
}

export function createConfigStore(options = {}) {
  const env = options.env || process.env;
  const dataDir = options.dataDir || env.AGENT_CONSOLE_DATA || path.join(CONSOLE_ROOT, ".data");
  const configFile = path.join(dataDir, "config.json");
  fs.mkdirSync(dataDir, { recursive: true });

  function defaults() {
    const workspace = path.resolve(env.AGENT_FLOW_WORKSPACE || process.cwd());
    return {
      workspaceRoot: workspace,
      mode: env.AGENT_CONSOLE_MODE === "mock" ? "mock" : "t3",
      t3Transport: normalizeTransport(env.AGENT_CONSOLE_T3_TRANSPORT),
      t3Endpoint: "",
      t3Token: "",
      t3BaseDir: String(env.AGENT_CONSOLE_T3_BASE_DIR || "").trim(),
      t3Provider: String(env.AGENT_CONSOLE_T3_PROVIDER || "").trim(),
      t3Model: String(env.AGENT_CONSOLE_T3_MODEL || "").trim(),
      workflowName: String(env.AGENT_CONSOLE_WORKFLOW_NAME || "agent-console-step").trim(),
      bossThreadId: String(env.AGENT_CONSOLE_BOSS_THREAD_ID || "").trim(),
      projectId: "",
      environmentId: "",
      waitTimeoutMs: Number(env.AGENT_CONSOLE_STEP_TIMEOUT_MS || 600000),
      parentRetryMs: Number(env.AGENT_CONSOLE_PARENT_RETRY_MS || 10000),
      rotateAfterRuns: Number(env.AGENT_CONSOLE_ROTATE_AFTER_RUNS ?? 20),
    };
  }

  function load() {
    let saved = {};
    if (fs.existsSync(configFile)) {
      try {
        saved = readJson(configFile, "控制台配置");
      } catch {
        saved = {};
      }
    }
    const merged = { ...defaults(), ...(saved && typeof saved === "object" ? saved : {}) };
    if (merged.mode !== "mock") merged.mode = "t3";
    merged.t3Transport = normalizeTransport(merged.t3Transport);
    merged.t3BaseDir = String(merged.t3BaseDir || "").trim();
    merged.t3Provider = String(merged.t3Provider || "").trim();
    merged.t3Model = String(merged.t3Model || "").trim();
    merged.workflowName = String(merged.workflowName || "agent-console-step").trim() || "agent-console-step";
    merged.bossThreadId = String(merged.bossThreadId || "").trim();
    merged.workspaceRoot = path.resolve(String(merged.workspaceRoot || defaults().workspaceRoot));
    merged.waitTimeoutMs = Number.isFinite(Number(merged.waitTimeoutMs))
      ? Math.max(1000, Number(merged.waitTimeoutMs))
      : 600000;
    merged.parentRetryMs = Number.isFinite(Number(merged.parentRetryMs))
      ? Math.max(100, Number(merged.parentRetryMs))
      : 10000;
    merged.rotateAfterRuns = Number.isFinite(Number(merged.rotateAfterRuns))
      ? Math.max(0, Math.floor(Number(merged.rotateAfterRuns)))
      : 20;
    return merged;
  }

  function save(patch = {}) {
    const current = load();
    const next = { ...current };
    if (typeof patch.workspaceRoot === "string" && patch.workspaceRoot.trim()) {
      next.workspaceRoot = path.resolve(patch.workspaceRoot.trim());
    }
    if (patch.mode === "mock" || patch.mode === "t3") next.mode = patch.mode;
    if (patch.t3Transport !== undefined) next.t3Transport = normalizeTransport(patch.t3Transport);
    if (typeof patch.t3Endpoint === "string") next.t3Endpoint = patch.t3Endpoint.trim();
    if (typeof patch.t3BaseDir === "string") next.t3BaseDir = patch.t3BaseDir.trim();
    if (typeof patch.t3Provider === "string") next.t3Provider = patch.t3Provider.trim();
    if (typeof patch.t3Model === "string") next.t3Model = patch.t3Model.trim();
    if (typeof patch.workflowName === "string" && patch.workflowName.trim()) {
      next.workflowName = patch.workflowName.trim();
    }
    if (typeof patch.bossThreadId === "string") next.bossThreadId = patch.bossThreadId.trim();
    if (typeof patch.projectId === "string") next.projectId = patch.projectId.trim();
    if (typeof patch.environmentId === "string") next.environmentId = patch.environmentId.trim();
    if (patch.clearT3Token === true) next.t3Token = "";
    if (typeof patch.t3Token === "string" && patch.t3Token.trim()) {
      next.t3Token = patch.t3Token.trim();
    }
    if (patch.waitTimeoutMs !== undefined) {
      const ms = Number(patch.waitTimeoutMs);
      if (Number.isFinite(ms) && ms >= 1000) next.waitTimeoutMs = Math.floor(ms);
    }
    if (patch.parentRetryMs !== undefined) {
      const ms = Number(patch.parentRetryMs);
      if (Number.isFinite(ms) && ms >= 100) next.parentRetryMs = Math.floor(ms);
    }
    if (patch.rotateAfterRuns !== undefined) {
      const n = Number(patch.rotateAfterRuns);
      if (Number.isFinite(n) && n >= 0) next.rotateAfterRuns = Math.floor(n);
    }
    fs.mkdirSync(dataDir, { recursive: true });
    writeJsonAtomic(configFile, next, 0o600);
    return next;
  }

  function effectiveConnection(config = load()) {
    const transport = normalizeTransport(config.t3Transport);
    const envEndpoint = env.T3_ACP_MCP_ENDPOINT || env.T3_MCP_ENDPOINT || "";
    const endpoint = (config.t3Endpoint || envEndpoint || DEFAULT_ENDPOINT).trim();
    let token = "";
    let source = "none";
    if (config.t3Token) {
      token = normalizeBearer(config.t3Token);
      source = "config";
    } else if (env.T3_ACP_MCP_AUTHORIZATION) {
      token = normalizeBearer(env.T3_ACP_MCP_AUTHORIZATION);
      source = "env:T3_ACP_MCP_AUTHORIZATION";
    } else if (env.T3_MCP_TOKEN) {
      token = normalizeBearer(env.T3_MCP_TOKEN);
      source = "env:T3_MCP_TOKEN";
    }
    const cliReady = Boolean(config.projectId || config.workspaceRoot);
    return {
      transport,
      endpoint,
      authorization: token,
      configured: transport === "mcp" ? Boolean(token) : cliReady,
      source: transport === "mcp" ? source : `cli:${transport}`,
      endpointSource: config.t3Endpoint ? "config" : envEndpoint ? "env" : "default",
      baseDir: config.t3BaseDir || "",
      provider: config.t3Provider || "",
      model: config.t3Model || "",
      workflowName: config.workflowName || "agent-console-step",
      bossThreadId: config.bossThreadId || "",
    };
  }

  function publicView(config = load()) {
    const conn = effectiveConnection(config);
    return {
      workspaceRoot: config.workspaceRoot,
      mode: config.mode,
      t3Transport: conn.transport,
      t3BaseDir: conn.baseDir,
      t3Provider: conn.provider,
      t3Model: conn.model,
      workflowName: conn.workflowName,
      bossThreadId: conn.bossThreadId,
      projectId: config.projectId,
      environmentId: config.environmentId,
      waitTimeoutMs: config.waitTimeoutMs,
      parentRetryMs: config.parentRetryMs,
      rotateAfterRuns: config.rotateAfterRuns,
      t3: {
        transport: conn.transport,
        endpoint: conn.endpoint,
        endpointSource: conn.endpointSource,
        configured: conn.configured,
        tokenSource: conn.source,
        tokenHint:
          conn.transport === "mcp"
            ? conn.configured
              ? "已配置（出于安全不回显）"
              : "未配置"
            : `官方 CLI 通道（${conn.transport}），无需 MCP Token`,
      },
      consoleRoot: CONSOLE_ROOT,
      dataDir,
    };
  }

  return { load, save, effectiveConnection, publicView, configFile, dataDir };
}
