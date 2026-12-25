import fs from "node:fs";
import path from "node:path";
import { T3McpClient } from "./t3-mcp-client.mjs";

/**
 * Detect T3 Code's parent-run lifecycle error: long-running console servers keep
 * using the MCP token of the parent thread, which becomes invalid when that
 * parent thread has no active run (e.g. after the initiating turn ended).
 */
export function isParentInactiveError(error) {
  const parts = [
    typeof error === "string" ? error : "",
    error?.message,
    error?.code,
    error?.cause?.message,
  ].filter(Boolean);
  return /parent_not_active|no longer owns an active thread run/i.test(parts.join(" "));
}

/**
 * Parse the strict 4-line employee return protocol from an assistant message.
 * Tolerates code fences, leading list markers and extra explanation around the lines.
 */
export function parseProtocol(text) {
  const raw = typeof text === "string" ? text : "";
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s>*`~-]+/, "").replace(/[`~]+$/, "").trim())
    .filter(Boolean);
  function find(prefix) {
    const re = new RegExp(`^${prefix}\\s*[:：]\\s*(.*)$`, "i");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const m = lines[i].match(re);
      if (m && m[1].trim()) return m[1].trim();
    }
    return "";
  }
  const statusRaw = find("STATUS");
  const status = statusRaw.toUpperCase().match(/\b(PASS|FAIL|BLOCKED)\b/)?.[1] || "";
  const artifact = find("ARTIFACT") || "NONE";
  const summary = find("SUMMARY");
  const nextAction = find("NEXT_ACTION");
  if (!status || !summary) {
    return { ok: false, status: "", artifact, summary: "", nextAction, raw };
  }
  return { ok: true, status, artifact, summary, nextAction, raw };
}

export function buildStepPrompt({
  taskId,
  workspaceRoot,
  state,
  step,
  employeeId,
  employeeName,
  roleFile,
  planEmployee,
  contextMode = "",
  employeeMemory = "",
  knowledgeContext = "",
  taskCheckpoint = "",
  experienceInbox = "",
  dispatchId = "",
  compact = false,
  knowledgeMode = "auto",
}) {
  const lines = [];
  if (compact) {
    lines.push(`继续执行步骤 ${step.id}（员工 ${employeeId}，沿用角色规范 \`${roleFile}\` 与工作目录 ${workspaceRoot || "."}）。`);
    if (taskCheckpoint) {
      lines.push("");
      lines.push(taskCheckpoint);
    }
    if (employeeMemory) {
      lines.push("");
      lines.push(employeeMemory);
    }
    if (knowledgeContext) {
      lines.push("");
      lines.push(knowledgeContext);
    }
    lines.push("");
    lines.push(`- task_id: ${taskId}`);
    lines.push(`- step_id: ${step.id}`);
    if (dispatchId) lines.push(`- dispatch_id: ${dispatchId}`);
    if (contextMode) lines.push(`- 上下文模式: ${contextMode}`);
    lines.push(`- 任务背景: ${state.request || "(见任务目录文件)"}`);
    lines.push(`- 本步骤目标: ${step.title || step.id}`);
    if (step.instructions) lines.push(`- 具体指令: ${step.instructions}`);
    lines.push(
      `- 输入文件/上游产物: ${
        Array.isArray(step.inputs) && step.inputs.length ? step.inputs.join("；") : "(无)"
      }`,
    );
    lines.push(
      `- 期望输出（必须真实写入）: ${
        Array.isArray(step.outputs) && step.outputs.length ? step.outputs.join("；") : "(按角色规范)"
      }`,
    );
    lines.push(
      `- 验收标准: ${
        Array.isArray(step.acceptance) && step.acceptance.length
          ? step.acceptance.join("；")
          : "(按角色规范)"
      }`,
    );
    if (step.last_result === "FAIL" && step.summary) {
      lines.push(
        `- 上一次失败摘要（retry_count=${step.retry_count ?? 0}/${step.max_retries ?? 0}）: ${step.summary}`,
      );
    }
    lines.push(
      `- 边界: 仅写授权范围与 outputs；不改 STATE.json/注册表/他人交接；${experienceInbox ? `可选经验卡 \`${experienceInbox}\`；` : ""}大输出落盘只传路径；阻塞/缺权限回 BLOCKED。`,
    );
    lines.push("结束时只回复四行协议（≤200 字）：STATUS / ARTIFACT / SUMMARY / NEXT_ACTION。");
    return lines.join("\n");
  }
  lines.push(`你是员工 ${employeeId}（${employeeName || employeeId}）。请先完整阅读并严格遵守角色规范 \`${roleFile}\`。`);
  if (workspaceRoot) {
    lines.push(`工作根目录：${workspaceRoot}`);
    lines.push(
      `- 路径规则: 所有相对路径均相对工作根目录 ${workspaceRoot}；如你的 shell 当前目录不是该目录，请先 cd 到该目录或使用绝对路径。`,
    );
    if (!knowledgeContext && knowledgeMode !== "none") {
      const knowledgeRoot = path.resolve(workspaceRoot, "knowledge");
      const indexes = [];
      try {
        if (fs.existsSync(knowledgeRoot)) {
          for (const ent of fs.readdirSync(knowledgeRoot, { withFileTypes: true })) {
            if (!ent.isDirectory()) continue;
            const rel = path.posix.join("knowledge", ent.name, "INDEX.md");
            if (fs.existsSync(path.resolve(workspaceRoot, rel))) indexes.push(rel);
          }
        }
      } catch {
        // ignore unreadable workspace knowledge directory
      }
      if (indexes.length) {
        lines.push(
          `- 共享知识库: 工作区存在 ${indexes.join("、")}；需要时先读相关索引或按关键词检索条目，避免整库读入上下文；完成后按角色规范追加新结论（只追加，不覆盖他人条目）。`,
        );
      }
    }
  }
  if (taskCheckpoint) {
    lines.push("");
    lines.push(taskCheckpoint);
  }
  if (employeeMemory) {
    lines.push("");
    lines.push(employeeMemory);
  }
  if (knowledgeContext) {
    lines.push("");
    lines.push(knowledgeContext);
  }
  lines.push("");
  lines.push(`- task_id: ${taskId}`);
  lines.push(`- step_id: ${step.id}`);
  if (dispatchId) lines.push(`- dispatch_id: ${dispatchId}`);
  if (contextMode) lines.push(`- 上下文模式: ${contextMode}（复用长期经验与必要输入，不默认携带全部旧对话）`);
  lines.push(`- 任务背景: ${state.request || "(见任务目录文件)"}`);
  lines.push(`- 本步骤目标: ${step.title || step.id}`);
  if (step.instructions) lines.push(`- 具体指令: ${step.instructions}`);
  lines.push(
    `- 输入文件/上游产物: ${
      Array.isArray(step.inputs) && step.inputs.length ? step.inputs.join("；") : "(无)"
    }`,
  );
  lines.push(
    `- 期望输出（必须真实写入）: ${
      Array.isArray(step.outputs) && step.outputs.length ? step.outputs.join("；") : "(按角色规范)"
    }`,
  );
  lines.push(
    `- 验收标准: ${
      Array.isArray(step.acceptance) && step.acceptance.length
        ? step.acceptance.join("；")
        : "(按角色规范)"
    }`,
  );
  if (step.last_result === "FAIL" && step.summary) {
    lines.push(
      `- 上一次尝试失败摘要（重试轮次，retry_count=${step.retry_count ?? 0}/${step.max_retries ?? 0}）: ${step.summary}`,
    );
  }
  lines.push(
    "- 允许写入范围: 角色规范授权范围及本步骤 outputs；其他文件只读；不得修改 STATE.json、员工注册表或他人交接文件",
  );
  lines.push("- 如需权限/风险操作或无法完成: 按角色规范返回 BLOCKED 并说明原因");
  if (experienceInbox) {
    lines.push(
      `- 可选经验沉淀（≤2KB，没有可复用经验可不写，框架会自动记录摘要）: 如本步骤有新事实/方法命令/踩坑反例/可复用产物，结束前写入 \`${experienceInbox}\`，使用小标题 \`## 新事实\`、\`## 新方法或命令\`、\`## 踩坑或反例\`、\`## 可复用产物\`；不要写入大段原始日志或敏感信息`,
    );
  }
  lines.push("- 上下文纪律: 只读当前步骤必要文件；优先读摘要/检索结果，避免把大文件或全部历史整文件塞入上下文");
  lines.push(
    "- 证据与结论纪律（默认）: 任何否定性/不可测结论（不存在、不支持、无法、无增量、0 B 等）必须写明作用域、证据等级、已尝试入口与失败分类；单一失败/权限或沙箱拒绝/公开源码 0 命中不得直接写成机制不存在或无增量，先区分权限/策略/参数/工具/版本差异 vs 机制不存在；未验证项标 [BOUND]/[UNRESOLVED]，区分 [EXP] 与 [EXP-归档]，数值做闭合/单位复算。",
  );
  lines.push("");
  lines.push("结束时只回复四行回传协议（总长度 ≤200 字），详细内容写入输出文件，不要回传日志全文：");
  lines.push("STATUS: PASS | FAIL | BLOCKED");
  lines.push("ARTIFACT: <写入的主要交接文件路径；无产物写 NONE>");
  lines.push("SUMMARY: <1-3 句核心结论、失败分类或阻塞原因>");
  lines.push("NEXT_ACTION: <建议编排器执行的下一步>");
  return lines.join("\n");
}

export function pickLatestAssistantMessage(readResult, options = {}) {
  const sourceItems = Array.isArray(readResult?.items)
    ? readResult.items
    : Array.isArray(readResult?.raw?.items)
      ? readResult.raw.items
      : [];
  const assistant = sourceItems.filter(
    (item) => item && item.type === "assistant_message" && typeof item.text === "string",
  );
  if (!assistant.length) return "";
  const minPosition = Number(options.minPosition);
  let candidates = assistant;
  if (options.minPosition !== undefined && options.minPosition !== null && Number.isFinite(minPosition)) {
    const allPositioned = assistant.every((a) => Number.isFinite(a.position));
    if (allPositioned) {
      candidates = assistant.filter((a) => a.position > minPosition);
    }
  }
  if (!candidates.length) return "";
  candidates.sort((a, b) => {
    const pa = Number.isFinite(a.position) ? a.position : 0;
    const pb = Number.isFinite(b.position) ? b.position : 0;
    if (pa !== pb) return pa - pb;
    return String(a.updatedAt || "").localeCompare(String(b.updatedAt || ""));
  });
  return candidates[candidates.length - 1].text;
}

export class T3Bridge {
  constructor({ endpoint, authorization, fetchImpl, projectId = "", environmentId = "" }) {
    this.mode = "t3";
    this.isMock = false;
    this.projectId = projectId;
    this.environmentId = environmentId;
    this.client = new T3McpClient({ endpoint, authorization, fetchImpl });
    this.contextCache = null;
  }

  async testConnection() {
    const env = await this.client.callTool("t3_environment_read", {});
    let threads = null;
    try {
      threads = await this.client.callTool("t3_thread_list", { limit: 5 });
    } catch {
      threads = null;
    }
    const current = threads?.threads?.find((t) => t.threadId === threads.currentThreadId);
    const context = {
      environmentId: env?.environmentId || this.environmentId || "",
      currentThreadId: threads?.currentThreadId || "",
      currentThreadTitle: current?.title || "T3 Code Console",
      projectId: this.projectId || threads?.projectId || "",
      projectName: current?.projectId || threads?.projectId || "",
      serverVersion: env?.serverVersion || "",
      label: env?.label || "",
    };
    this.contextCache = context;
    if (!context.environmentId) {
      throw new Error("T3 Code 未返回 environmentId，无法确认连接上下文");
    }
    return {
      ok: true,
      mode: "t3",
      ...context,
      environment: env,
    };
  }

  async getContext() {
    if (!this.contextCache) await this.testConnection();
    return this.contextCache;
  }

  async launch({ title, message, environmentId = "" }) {
    const ctx = await this.getContext();
    const targetEnv = String(environmentId || "").trim() || ctx.environmentId;
    const args = {
      title,
      message,
      environmentId: targetEnv,
      projectId: targetEnv === ctx.environmentId ? ctx.projectId : undefined,
    };
    if (ctx.currentThreadId && targetEnv === ctx.environmentId) {
      args.delegatedFrom = {
        environmentId: ctx.environmentId,
        threadId: ctx.currentThreadId,
        title: ctx.currentThreadTitle || "T3 Code Console",
      };
    }
    const res = await this.client.callTool("t3_thread_launch", args, { timeoutMs: 60000 });
    if (!res || typeof res !== "object" || !res.threadId) {
      throw new Error(`t3_thread_launch 返回异常: ${JSON.stringify(res).slice(0, 300)}`);
    }
    return res;
  }

  async send({ threadId, message, freshContext, environmentId = "" }) {
    const args = {
      threadId,
      message,
      mode: "auto",
      freshContext: Boolean(freshContext),
    };
    if (String(environmentId || "").trim()) args.environmentId = String(environmentId).trim();
    return this.client.callTool("t3_thread_send", args, { timeoutMs: 60000 });
  }

  async wait({ threadId, timeoutMs = 5000, environmentId = "" }) {
    const args = { threadId, timeoutMs: Math.min(Math.max(1000, timeoutMs), 45000) };
    if (String(environmentId || "").trim()) args.environmentId = String(environmentId).trim();
    const res = await this.client.callTool(
      "t3_thread_wait",
      args,
      { timeoutMs: Math.max(60000, timeoutMs + 15000) },
    );
    if (!res || typeof res !== "object") {
      return { status: "completed", timedOut: false, raw: res };
    }
    return res;
  }

  async read({ threadId, minPosition, environmentId = "" }) {
    const args = { threadId, limit: 100, maxCharsPerItem: 8000 };
    if (String(environmentId || "").trim()) args.environmentId = String(environmentId).trim();
    const res = await this.client.callTool("t3_thread_read", args, { timeoutMs: 60000 });
    const text = pickLatestAssistantMessage(res, { minPosition });
    return {
      raw: res,
      items: Array.isArray(res?.items) ? res.items : [],
      lastAssistantText: text,
      protocol: parseProtocol(text),
    };
  }

  async interrupt({ threadId, environmentId = "" }) {
    const args = { threadId };
    if (String(environmentId || "").trim()) args.environmentId = String(environmentId).trim();
    return this.client.callTool("t3_thread_interrupt", args);
  }
}
