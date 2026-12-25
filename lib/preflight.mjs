import fs from "node:fs";
import path from "node:path";
import {
  CONSOLE_ROOT,
  checkWorkspaceWritable,
  nowIso,
  readJson,
  registryPathOf,
} from "./workspace.mjs";
import { BUILTIN_TEMPLATES_FILE, listRoleFiles, loadTemplates } from "./templates.mjs";
import { loadKnowledgeEntries } from "./knowledge-context.mjs";
import { buildStepContext } from "./context-builder.mjs";

function listMd(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort();
}

/**
 * Read-only first-use preflight report: Node/in-process engine, workspace writability,
 * roles/templates, registry, knowledge, connection source and mode.
 */
export function buildPreflightReport({ workspaceRoot, config = {}, publicConfig = {}, env = process.env } = {}) {
  const root = path.resolve(workspaceRoot || config.workspaceRoot || env.AGENT_FLOW_WORKSPACE || process.cwd());
  const workspaceCheck = checkWorkspaceWritable(root, { create: false });
  const builtinRoles = listMd(path.join(CONSOLE_ROOT, "assets", "roles"));
  const workspaceRoles = listMd(path.join(root, ".agents", "roles"));
  const allRoles = listRoleFiles(root);
  const customRoles = workspaceRoles.filter((name) => !builtinRoles.includes(name));

  let builtinTemplates = [];
  let templatesError = null;
  let customTemplates = [];
  try {
    const builtin = readJson(BUILTIN_TEMPLATES_FILE, "内置模板");
    builtinTemplates = (builtin.templates || []).map((t) => t.id);
    const merged = loadTemplates(root);
    customTemplates = merged.custom_templates || [];
    templatesError = merged.custom_templates_error || null;
  } catch (error) {
    templatesError = error.message;
  }

  let registry = { exists: false, count: 0, error: null };
  const regPath = registryPathOf(root);
  if (fs.existsSync(regPath)) {
    try {
      const reg = readJson(regPath, "员工线程注册表");
      registry = {
        exists: true,
        count: Object.keys(reg.employees || {}).length,
        error: null,
      };
    } catch (error) {
      registry = { exists: true, count: 0, error: error.message };
    }
  }

  let knowledge = { entries: 0, error: null };
  try {
    knowledge = { entries: loadKnowledgeEntries(root).length, error: null };
  } catch (error) {
    knowledge = { entries: 0, error: error.message };
  }

  const mode = publicConfig.mode || config.mode || "t3";
  const connection = publicConfig.t3 || {
    endpoint: config.t3Endpoint || env.T3_ACP_MCP_ENDPOINT || "http://127.0.0.1:3773/mcp",
    configured: Boolean(config.t3Token || env.T3_ACP_MCP_AUTHORIZATION || env.T3_MCP_TOKEN),
    source: config.t3Token
      ? "config"
      : env.T3_ACP_MCP_AUTHORIZATION
        ? "env:T3_ACP_MCP_AUTHORIZATION"
        : env.T3_MCP_TOKEN
          ? "env:T3_MCP_TOKEN"
          : "none",
  };

  const ok = workspaceCheck.ok && !templatesError && !registry.error && !knowledge.error;

  return {
    ok,
    generatedAt: nowIso(),
    consoleRoot: CONSOLE_ROOT,
    dataDir: publicConfig.dataDir || null,
    node: process.version,
    engine: { mode: "node-in-process", ok: true },
    mode,
    connection: {
      endpoint: connection.endpoint || "",
      endpointSource: connection.endpointSource || "",
      configured: Boolean(connection.configured),
      source: connection.source || "none",
    },
    workspace: {
      root,
      exists: fs.existsSync(root),
      writable: workspaceCheck.ok,
      writableWorkspace: workspaceCheck.writableWorkspace,
      writableAgentFlow: workspaceCheck.writableAgentFlow,
      error: workspaceCheck.error,
    },
    roles: {
      builtin: builtinRoles,
      workspace: workspaceRoles,
      custom: customRoles,
      all: allRoles,
      count: allRoles.length,
      missing_builtin: builtinRoles.filter((name) => !workspaceRoles.includes(name)),
    },
    templates: {
      builtin: builtinTemplates,
      custom: customTemplates,
      merged: [...new Set([...builtinTemplates, ...customTemplates])],
      error: templatesError,
    },
    registry,
    knowledge,
  };
}

/**
 * Read-only plan preview: lists knowledge sources selected by the framework's
 * Top-k retrieval and estimates injected chars per step (no task created).
 */
export function previewPlanInjection({ workspaceRoot, request = "", plan, mode = "t3" } = {}) {
  const root = path.resolve(workspaceRoot || process.cwd());
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const employees = plan?.employees && typeof plan.employees === "object" ? plan.employees : {};
  let registryEmployees = {};
  const regPath = registryPathOf(root);
  if (fs.existsSync(regPath)) {
    try {
      const reg = readJson(regPath, "员工线程注册表");
      if (reg?.employees && typeof reg.employees === "object") registryEmployees = reg.employees;
    } catch {
      registryEmployees = {};
    }
  }
  const previews = steps.map((step) => {
    const employee = String(step?.employee || "");
    const meta = employees[employee] || {};
    const regEntry = registryEmployees[employee];
    const snapshot = regEntry && typeof regEntry === "object"
      ? {
          status: regEntry.status || "uninitialized",
          threadId: regEntry.threadId || regEntry.thread_id || "",
          last_task_id: regEntry.last_task_id || null,
          knowledge_mode: regEntry.knowledge_mode || "auto",
          knowledge_dirs: Array.isArray(regEntry.knowledge_dirs) ? regEntry.knowledge_dirs : [],
          environmentId: regEntry.environmentId || "",
          run_count: Number(regEntry.run_count) || 0,
        }
      : undefined;
    const roleFile = String(step?.role_file || meta.role_file || regEntry?.role_file || `.agents/roles/${employee}.md`);
    const rolePath = path.isAbsolute(roleFile) ? roleFile : path.resolve(root, roleFile);
    const roleExists = fs.existsSync(rolePath);
    const context = buildStepContext({
      workspaceRoot: root, step: step || {}, snapshot, planEmployee: meta, state: { request }, employeeId: employee,
      employeeName: meta.name || employee, isMock: mode === "mock",
    });
    const knowledgeChars = context.knowledgeContext.length;
    const knowledgeEntries = context.knowledgeEntries.map((entry) => ({
      id: entry.id,
      title: entry.title,
      tags: entry.tags,
      employee: entry.employee,
      source_file: entry.source_file,
    }));
    const baseText = [
      roleFile,
      step?.title || "",
      step?.instructions || "",
      ...(Array.isArray(step?.inputs) ? step.inputs : []),
      ...(Array.isArray(step?.outputs) ? step.outputs : []),
      ...(Array.isArray(step?.acceptance) ? step.acceptance : []),
    ].join("\n");
    const employeeMemoryChars = context.employeeMemory.length;
    return {
      id: step?.id || "",
      title: step?.title || step?.id || "",
      employee,
      role_file: roleFile,
      context_mode: context.contextMode,
      knowledge_mode: context.knowledgeMode,
      knowledge_dirs: context.knowledgeDirs,
      checkpoint_chars: context.taskCheckpoint.length,
      role_exists: roleExists,
      knowledge_entries: knowledgeEntries,
      knowledge_chars: knowledgeChars,
      employee_memory_chars: employeeMemoryChars,
      estimated_prompt_chars: baseText.length + employeeMemoryChars + knowledgeChars + context.taskCheckpoint.length,
    };
  });
  const totals = previews.reduce(
    (acc, item) => {
      acc.steps += 1;
      acc.knowledge_chars += item.knowledge_chars;
      acc.employee_memory_chars += item.employee_memory_chars;
      acc.estimated_prompt_chars += item.estimated_prompt_chars;
      return acc;
    },
    { steps: 0, knowledge_chars: 0, employee_memory_chars: 0, estimated_prompt_chars: 0 },
  );
  return { workspaceRoot: root, request, steps: previews, totals };
}
