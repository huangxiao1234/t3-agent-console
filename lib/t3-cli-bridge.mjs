import { randomUUID } from "node:crypto";
import { createCli } from "./t3-cli.mjs";
import { parseProtocol } from "./t3-bridge.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PENDING_THREAD_STATUSES = new Set([
  "running",
  "starting",
  "preparing",
  "queued",
  "waiting",
]);

const TERMINAL_THREAD_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "error",
  "idle",
]);

const TERMINAL_WORKFLOW_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "paused",
]);

function msToWorkflowTimeout(ms) {
  const seconds = Math.max(10, Math.ceil((Number(ms) || 600000) / 1000));
  if (seconds % 60 === 0) return `${seconds / 60} minutes`;
  return `${seconds} seconds`;
}

function isFailedStatus(status) {
  return ["failed", "cancelled", "canceled", "error", "paused"].includes(
    String(status || "").toLowerCase(),
  );
}

/**
 * Pick the assistant reply from `t3 thread show --json`.
 * When `runId` is specified, strictly matches that run so direct user chats
 * in the same employee thread are never mistaken for this step's output.
 */
export function pickAssistantMessageForRun(showResult, { runId = "" } = {}) {
  const messages = Array.isArray(showResult?.messages) ? showResult.messages : [];
  const assistants = messages.filter(
    (m) => m && m.role === "assistant" && typeof m.text === "string",
  );
  if (runId) {
    const matched = assistants.filter((m) => m.runId === runId);
    return matched.length ? matched[matched.length - 1].text : "";
  }
  return assistants.length ? assistants[assistants.length - 1].text : "";
}

function extractWorkflowDetail(showResult) {
  const run = showResult?.run || {};
  const step = Array.isArray(showResult?.steps) ? showResult.steps[0] : null;
  return String(step?.detail || run.detail || "").trim();
}

export class T3CliBridge {
  constructor({
    transport = "cli",
    projectId = "",
    workspaceRoot = "",
    environmentId = "",
    baseDir = "",
    provider = "",
    model = "",
    workflowName = "agent-console-step",
    stepTimeout = "",
    waitTimeoutMs = 600000,
    pollMs = 500,
    env = process.env,
    cliImpl = null,
  } = {}) {
    this.mode = "t3";
    this.transport = transport === "workflow" ? "workflow" : "cli";
    this.isMock = false;
    this.supportsRunId = true;
    this.supportsFreshContext = false;
    this.projectId = String(projectId || "").trim();
    this.workspaceRoot = String(workspaceRoot || "").trim();
    this.environmentId = String(environmentId || "").trim();
    this.baseDir = String(baseDir || "").trim();
    this.provider = String(provider || "").trim();
    this.model = String(model || "").trim();
    this.workflowName = String(workflowName || "agent-console-step").trim();
    this.stepTimeout = String(stepTimeout || "").trim() || msToWorkflowTimeout(waitTimeoutMs);
    this.pollMs = Math.max(20, Number(pollMs) || 500);
    this.cli = cliImpl || createCli(env, { baseDir: this.baseDir });
  }

  get projectRef() {
    return this.projectId || this.workspaceRoot;
  }

  async testConnection() {
    const project = this.projectRef;
    if (!project) {
      throw new Error("未配置 projectId 或工作区路径，无法通过官方 T3 CLI 连接项目");
    }
    const threads = await this.cli(["thread", "list", "--project", project]);
    const list = Array.isArray(threads) ? threads : [];
    const info = {
      ok: true,
      mode: "t3",
      transport: this.transport,
      environmentId: this.environmentId || "",
      currentThreadId: "",
      currentThreadTitle: "T3 Code CLI",
      projectId: this.projectId || list[0]?.projectId || project,
      serverVersion: "",
      label:
        this.transport === "workflow"
          ? `T3 官方 Workflow（${this.workflowName}）`
          : "T3 官方 CLI（独立线程）",
      threadCount: list.length,
    };
    if (this.transport === "workflow") {
      const runs = await this.cli(["workflow", "list"]);
      info.workflowCount = Array.isArray(runs) ? runs.length : 0;
    }
    return info;
  }

  async getContext() {
    return {
      environmentId: this.environmentId || "",
      projectId: this.projectRef,
      transport: this.transport,
    };
  }

  #assertLocalEnvironment(environmentId) {
    const target = String(environmentId || "").trim();
    if (!target) return;
    if (!this.environmentId || target !== this.environmentId) {
      throw new Error(
        `官方 t3 CLI 通道仅操作本机环境，无法路由到远程 environmentId=${target}；请使用 MCP 通道调用已通过 t3 environment link 链接的远端环境`,
      );
    }
  }

  async launch({ title, message, dispatchId = "", environmentId = "" }) {
    this.#assertLocalEnvironment(environmentId);
    if (this.transport === "workflow") {
      return this.#launchWorkflow({ title, message, dispatchId });
    }
    const project = this.projectRef;
    if (!project) {
      throw new Error("未配置 projectId 或工作区路径，无法创建独立员工线程");
    }
    const args = ["thread", "start", project, "-", "--title", title];
    if (this.provider && this.model) {
      args.push("--provider", this.provider, "--model", this.model);
    }
    const res = await this.cli(args, message);
    if (!res || typeof res !== "object" || !res.threadId) {
      throw new Error(`t3 thread start 返回异常: ${JSON.stringify(res).slice(0, 300)}`);
    }
    let link = res.link || null;
    if (!link) {
      try {
        const shown = await this.cli(["thread", "show", res.threadId, "--messages", "1"]);
        link = shown?.thread?.link || null;
      } catch {
        // link is best-effort metadata
      }
    }
    return {
      threadId: res.threadId,
      projectId: res.projectId || project,
      runId: res.runId || null,
      link,
      status: "starting",
    };
  }

  async #launchWorkflow({ title, message, dispatchId }) {
    const project = this.projectRef;
    if (!project) {
      throw new Error("未配置 projectId 或工作区路径，无法启动 Workflow 员工步骤");
    }
    const key = String(dispatchId || randomUUID());
    const payload = JSON.stringify({
      threadId: "",
      project,
      title: String(title || "员工线程"),
      provider: this.provider,
      model: this.model,
      brief: String(message || ""),
      timeout: this.stepTimeout,
    });
    const started = await this.cli([
      "workflow",
      "start",
      this.workflowName,
      "--key",
      key,
      "--input",
      payload,
    ]);
    const workflowRunId = started?.run?.runId || "";
    if (!workflowRunId) {
      throw new Error(`t3 workflow start 返回异常: ${JSON.stringify(started).slice(0, 300)}`);
    }
    const deadline = Date.now() + 15000;
    let threadId = started?.steps?.[0]?.threadId || started?.run?.result?.threadId || "";
    let lastShown = started;
    while (!threadId && Date.now() < deadline) {
      const status = String(lastShown?.run?.status || "").toLowerCase();
      if (TERMINAL_WORKFLOW_STATUSES.has(status)) break;
      await sleep(Math.min(this.pollMs, 300));
      lastShown = await this.cli(["workflow", "show", workflowRunId]);
      threadId =
        lastShown?.steps?.[0]?.threadId || lastShown?.run?.result?.threadId || "";
    }
    if (!threadId) {
      const status = String(lastShown?.run?.status || "").toLowerCase();
      const detail = extractWorkflowDetail(lastShown);
      throw new Error(
        `Workflow 启动未返回员工 threadId（runId=${workflowRunId}, status=${status || "unknown"}${detail ? `: ${detail}` : ""}）`,
      );
    }
    let link = null;
    try {
      const shown = await this.cli(["thread", "show", threadId, "--messages", "1"]);
      link = shown?.thread?.link || null;
    } catch {
      // link is best-effort metadata
    }
    return {
      threadId,
      workflowRunId,
      link,
      status: "starting",
    };
  }

  async send({ threadId, message, dispatchId = "", environmentId = "" }) {
    this.#assertLocalEnvironment(environmentId);
    if (!threadId) throw new Error("send 需要 threadId");
    if (this.transport === "workflow") {
      const key = String(dispatchId || randomUUID());
      const payload = JSON.stringify({
        threadId,
        project: this.projectRef,
        title: "",
        provider: this.provider,
        model: this.model,
        brief: String(message || ""),
        timeout: this.stepTimeout,
      });
      const started = await this.cli([
        "workflow",
        "start",
        this.workflowName,
        "--key",
        key,
        "--input",
        payload,
      ]);
      const workflowRunId = started?.run?.runId || "";
      if (!workflowRunId) {
        throw new Error(`t3 workflow start 返回异常: ${JSON.stringify(started).slice(0, 300)}`);
      }
      return {
        threadId,
        workflowRunId,
        status: started?.run?.status || "starting",
        delivery: "workflow",
      };
    }
    const res = await this.cli(["thread", "send", threadId, "-"], message);
    return {
      threadId: res?.threadId || threadId,
      link: res?.link || null,
      messageId: res?.messageId || null,
      runId: res?.runId || null,
      status: res?.status || "starting",
      delivery: res?.delivery || "started",
    };
  }

  async notifyThread({ threadId, message }) {
    if (!threadId) throw new Error("notifyThread 需要 threadId");
    const res = await this.cli(["thread", "send", threadId, "-"], message);
    return {
      threadId: res?.threadId || threadId,
      messageId: res?.messageId || null,
      runId: res?.runId || null,
      status: res?.status || "starting",
      delivery: res?.delivery || "started",
    };
  }

  async wait({ threadId, runId = "", workflowRunId = "", timeoutMs = 5000, environmentId = "" }) {
    this.#assertLocalEnvironment(environmentId);
    if (this.transport === "workflow" && workflowRunId) {
      return this.#waitWorkflow({ threadId, workflowRunId, timeoutMs });
    }
    const deadline = performance.now() + Math.max(100, Number(timeoutMs) || 5000);
    for (;;) {
      const shown = await this.cli(["thread", "show", threadId, "--messages", "20"]);
      const thread = shown?.thread || {};
      const status = String(thread.status || "").toLowerCase();
      const activeRunId = thread.activeRunId || "";
      const latestRunId = thread.latestRunId || "";
      if (runId) {
        const hasAssistantReply = Boolean(pickAssistantMessageForRun(shown, { runId }));
        if (hasAssistantReply && activeRunId !== runId) {
          return { threadId, runId, status: "completed", timedOut: false, raw: shown };
        }
        if (activeRunId !== runId && !activeRunId) {
          if (latestRunId === runId && TERMINAL_THREAD_STATUSES.has(status)) {
            return {
              threadId,
              runId,
              status,
              error: shown?.error || "",
              timedOut: false,
              raw: shown,
            };
          }
          if (isFailedStatus(status)) {
            return {
              threadId,
              runId,
              status: "failed",
              error: shown?.error || "前一回合失败，排队回合未执行",
              timedOut: false,
              raw: shown,
            };
          }
        }
      } else if (!activeRunId && !PENDING_THREAD_STATUSES.has(status)) {
        return {
          threadId,
          status: status || "completed",
          error: shown?.error || "",
          timedOut: false,
          raw: shown,
        };
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        return {
          threadId,
          runId: runId || null,
          status: activeRunId ? "running" : status || "running",
          timedOut: true,
          raw: shown,
        };
      }
      await sleep(Math.min(this.pollMs, Math.max(20, remaining)));
    }
  }

  async #waitWorkflow({ threadId, workflowRunId, timeoutMs }) {
    const deadline = performance.now() + Math.max(100, Number(timeoutMs) || 5000);
    for (;;) {
      const shown = await this.cli(["workflow", "show", workflowRunId]);
      const run = shown?.run || {};
      const status = String(run.status || "").toLowerCase();
      if (TERMINAL_WORKFLOW_STATUSES.has(status)) {
        return {
          threadId: threadId || shown?.steps?.[0]?.threadId || run.result?.threadId || "",
          workflowRunId,
          status,
          error: isFailedStatus(status) ? extractWorkflowDetail(shown) : "",
          timedOut: false,
          raw: shown,
        };
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        return {
          threadId,
          workflowRunId,
          status: status || "waiting",
          timedOut: true,
          raw: shown,
        };
      }
      await sleep(Math.min(this.pollMs, Math.max(20, remaining)));
    }
  }

  async read({ threadId, runId = "", workflowRunId = "", environmentId = "" }) {
    this.#assertLocalEnvironment(environmentId);
    if (this.transport === "workflow" && workflowRunId) {
      const shown = await this.cli(["workflow", "show", workflowRunId]);
      const status = String(shown?.run?.status || "").toLowerCase();
      const text =
        typeof shown?.run?.result?.text === "string" ? shown.run.result.text : "";
      const error = isFailedStatus(status) ? extractWorkflowDetail(shown) || `Workflow 状态: ${status}` : null;
      return {
        raw: shown,
        items: [],
        lastAssistantText: text,
        protocol: parseProtocol(text),
        error,
      };
    }
    const shown = await this.cli(["thread", "show", threadId, "--messages", "40"]);
    const text = pickAssistantMessageForRun(shown, { runId });
    const status = String(shown?.thread?.status || "").toLowerCase();
    const error =
      !text && isFailedStatus(status)
        ? String(shown?.error || `线程状态: ${status}`)
        : null;
    return {
      raw: shown,
      items: Array.isArray(shown?.messages) ? shown.messages : [],
      lastAssistantText: text,
      protocol: parseProtocol(text),
      error,
    };
  }

  async interrupt({ threadId = "", workflowRunId = "" } = {}) {
    if (this.transport === "workflow" && workflowRunId) {
      const res = await this.cli([
        "workflow",
        "cancel",
        workflowRunId,
        "--reason",
        "console interrupt",
      ]);
      return { threadId, workflowRunId, interrupted: true, raw: res };
    }
    return {
      threadId,
      interrupted: false,
      unsupported: true,
      reason: "官方 t3 thread CLI 不支持 interrupt 子命令",
    };
  }
}
