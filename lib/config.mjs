import fs from "node:fs";
import path from "node:path";
import { CONSOLE_ROOT, readJson, writeJsonAtomic } from "./workspace.mjs";

const DEFAULT_ENDPOINT = "http://127.0.0.1:3773/mcp";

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
      t3Endpoint: "",
      t3Token: "",
      projectId: "",
      environmentId: "",
      waitTimeoutMs: Number(env.AGENT_CONSOLE_STEP_TIMEOUT_MS || 600000),
      parentRetryMs: Number(env.AGENT_CONSOLE_PARENT_RETRY_MS || 10000),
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
    merged.workspaceRoot = path.resolve(String(merged.workspaceRoot || defaults().workspaceRoot));
    merged.waitTimeoutMs = Number.isFinite(Number(merged.waitTimeoutMs))
      ? Math.max(1000, Number(merged.waitTimeoutMs))
      : 600000;
    merged.parentRetryMs = Number.isFinite(Number(merged.parentRetryMs))
      ? Math.max(100, Number(merged.parentRetryMs))
      : 10000;
    return merged;
  }

  function save(patch = {}) {
    const current = load();
    const next = { ...current };
    if (typeof patch.workspaceRoot === "string" && patch.workspaceRoot.trim()) {
      next.workspaceRoot = path.resolve(patch.workspaceRoot.trim());
    }
    if (patch.mode === "mock" || patch.mode === "t3") next.mode = patch.mode;
    if (typeof patch.t3Endpoint === "string") next.t3Endpoint = patch.t3Endpoint.trim();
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
    fs.mkdirSync(dataDir, { recursive: true });
    writeJsonAtomic(configFile, next, 0o600);
    return next;
  }

  function effectiveConnection(config = load()) {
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
    return {
      endpoint,
      authorization: token,
      configured: Boolean(token),
      source,
      endpointSource: config.t3Endpoint ? "config" : envEndpoint ? "env" : "default",
    };
  }

  function publicView(config = load()) {
    const conn = effectiveConnection(config);
    return {
      workspaceRoot: config.workspaceRoot,
      mode: config.mode,
      projectId: config.projectId,
      environmentId: config.environmentId,
      waitTimeoutMs: config.waitTimeoutMs,
      parentRetryMs: config.parentRetryMs,
      t3: {
        endpoint: conn.endpoint,
        endpointSource: conn.endpointSource,
        configured: conn.configured,
        tokenSource: conn.source,
        tokenHint: conn.configured ? "已配置（出于安全不回显）" : "未配置",
      },
      consoleRoot: CONSOLE_ROOT,
      dataDir,
    };
  }

  return { load, save, effectiveConnection, publicView, configFile, dataDir };
}
