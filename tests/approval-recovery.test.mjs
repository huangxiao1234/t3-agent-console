import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsoleServer } from "../server.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { removeDir } from "./helpers.mjs";

const PARENT_ERROR =
  'T3 Code 工具 t3_thread_send 返回错误: {"_tag":"OrchestratorMcpFailure","code":"parent_not_active","message":"The calling provider no longer owns an active thread run."}';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 20000, interval = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

function makeHarness(bridge) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-approval-test-"));
  const workspace = path.join(tmp, "workspace");
  const app = createConsoleServer({
    dataDir: path.join(tmp, "data"),
    mockBridge: bridge,
    env: {
      ...process.env,
      T3_ACP_MCP_ENDPOINT: "",
      T3_ACP_MCP_AUTHORIZATION: "",
      T3_MCP_TOKEN: "",
      AGENT_FLOW_WORKSPACE: workspace,
      AGENT_CONSOLE_MODE: "mock",
      AGENT_CONSOLE_PARENT_RETRY_MS: "100",
    },
  });
  return { tmp, workspace, app };
}

async function api(base, route, { method = "GET", body } = {}) {
  const res = await fetch(`${base}/api/${route}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

class ApprovalBridge extends MockBridge {
  constructor() {
    super({ delayMs: 5 });
    this.blockNextRead = true;
    this.failNextSend = true;
    this.parentFailures = 0;
    this.continuationSends = 0;
  }

  async read(args) {
    if (this.blockNextRead) {
      this.blockNextRead = false;
      return {
        raw: {},
        items: [],
        lastAssistantText: "",
        protocol: {
          ok: true,
          status: "BLOCKED",
          artifact: "NONE",
          summary: "需要人工批准后继续",
          nextAction: "等待审批",
        },
      };
    }
    return super.read(args);
  }

  async send(args) {
    const isApprovalContinuation = String(args?.message || "").includes("用户已批准审批请求");
    if (isApprovalContinuation && this.failNextSend) {
      this.failNextSend = false;
      this.parentFailures += 1;
      throw new Error(PARENT_ERROR);
    }
    if (isApprovalContinuation) this.continuationSends += 1;
    return super.send(args);
  }
}

const PLAN = {
  employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
  steps: [
    {
      id: "review",
      title: "审查",
      employee: "analyst",
      depends_on: [],
      instructions: "审查并等待审批",
      inputs: [],
      outputs: [".agent-flow/<task_id>/handoffs/review.md"],
      acceptance: ["handoff exists"],
      max_retries: 0,
    },
  ],
};

test("approved task retries parent_not_active continuation and finishes once", async () => {
  const bridge = new ApprovalBridge();
  const h = makeHarness(bridge);
  const { port } = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  try {
    await api(base, "workspace/bootstrap", { method: "POST", body: {} });
    const created = await api(base, "tasks", {
      method: "POST",
      body: { taskId: "approval-retry", request: "审批恢复", plan: PLAN, autoRun: true },
    });
    assert.equal(created.status, 201);
    const waiting = await waitFor(
      async () => {
        const res = await api(base, "tasks/approval-retry");
        return res.data.task.status === "WAITING_APPROVAL" && !res.data.running ? res.data : null;
      },
      { label: "task WAITING_APPROVAL" },
    );
    assert.equal(waiting.state.steps[0].status, "RUNNING");
    assert.equal(waiting.state.steps[0].attempt, 1);

    const approved = await api(base, "tasks/approval-retry/approve", {
      method: "POST",
      body: { decision: "approved", note: "继续" },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.data.ok, true);
    assert.equal(approved.data.resumed, true);
    assert.equal(approved.data.warning, null);

    const done = await waitFor(
      async () => {
        const res = await api(base, "tasks/approval-retry");
        return res.data.task.status === "DONE" && !res.data.running ? res.data : null;
      },
      { label: "approved task DONE", timeout: 25000 },
    );
    assert.equal(done.state.steps[0].status, "PASS");
    assert.equal(done.state.steps[0].attempt, 1, "approval continuation must keep the original attempt");
    assert.equal(done.state.approval.decision, "approved");
    assert.equal(bridge.parentFailures, 1);
    assert.equal(bridge.continuationSends, 1, "employee must receive exactly one successful continuation");
    assert.equal(done.pending_resume, null);
    const events = fs.readFileSync(
      path.join(h.workspace, ".agent-flow", "approval-retry", "console-events.jsonl"),
      "utf8",
    );
    assert.match(events, /审批恢复指令暂未送达/);
    assert.match(events, /已向员工 analyst 发送审批通过后的恢复指令/);
  } finally {
    await h.app.close();
    await removeDir(h.tmp);
  }
});

test("approval is rejected with 409 when the employee thread was reused by another task", async () => {
  const bridge = new ApprovalBridge();
  bridge.failNextSend = false;
  const h = makeHarness(bridge);
  const { port } = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  try {
    await api(base, "workspace/bootstrap", { method: "POST", body: {} });
    await api(base, "tasks", {
      method: "POST",
      body: { taskId: "approval-a", request: "任务A", plan: PLAN, autoRun: true },
    });
    await waitFor(
      async () => {
        const res = await api(base, "tasks/approval-a");
        return res.data.task.status === "WAITING_APPROVAL" && !res.data.running ? res.data : null;
      },
      { label: "task A WAITING_APPROVAL" },
    );

    await api(base, "tasks", {
      method: "POST",
      body: { taskId: "approval-b", request: "任务B复用同一员工", plan: PLAN, autoRun: true },
    });
    const doneB = await waitFor(
      async () => {
        const res = await api(base, "tasks/approval-b");
        return res.data.task.status === "DONE" && !res.data.running ? res.data : null;
      },
      { label: "task B DONE" },
    );
    assert.equal(doneB.state.steps[0].status, "PASS");

    const approved = await api(base, "tasks/approval-a/approve", {
      method: "POST",
      body: { decision: "approved", note: "继续" },
    });
    assert.equal(approved.status, 409);
    assert.match(approved.data.error, /无法确认|最近用于任务/);
    assert.equal(bridge.continuationSends, 0, "no continuation may be sent to a thread owned by another task");
    const stillWaiting = await api(base, "tasks/approval-a");
    assert.equal(stillWaiting.data.task.status, "WAITING_APPROVAL");
    assert.equal(stillWaiting.data.state.approval.pending, true);
    assert.equal(stillWaiting.data.state.steps[0].status, "RUNNING");
  } finally {
    await h.app.close();
    await removeDir(h.tmp);
  }
});
