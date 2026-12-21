import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createConsoleServer } from "../server.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const TEMPLATES = JSON.parse(
  fs.readFileSync(path.join(ROOT, "templates", "plans.json"), "utf8"),
).templates;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 8000, interval = 40, label = "condition" } = {}) {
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

function makeHarness(options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-console-test-"));
  const workspace = path.join(tmp, "workspace");
  const dataDir = path.join(tmp, "data");
  const env = {
    ...process.env,
    T3_ACP_MCP_ENDPOINT: "",
    T3_ACP_MCP_AUTHORIZATION: "",
    T3_MCP_TOKEN: "",
    AGENT_FLOW_WORKSPACE: workspace,
    AGENT_CONSOLE_MODE: "mock",
  };
  const app = createConsoleServer({
    dataDir,
    env,
    mockDelayMs: 5,
    ...options,
  });
  return { tmp, workspace, dataDir, app, env };
}

async function requestJson(base, pathname, { method = "GET", body, expectStatus } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${pathname}`, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (expectStatus !== undefined) {
    assert.equal(res.status, expectStatus, `${method} ${pathname} -> ${res.status}: ${text}`);
  } else {
    assert.ok(res.ok, `${method} ${pathname} -> ${res.status}: ${text}`);
  }
  return data;
}

async function createTask(base, { taskId, request, templateId, autoRun = true }) {
  const template = TEMPLATES.find((t) => t.id === templateId);
  assert.ok(template, `template ${templateId}`);
  return requestJson(base, "/api/tasks", {
    method: "POST",
    body: {
      taskId,
      request,
      maxRetries: 2,
      plan: template.plan,
      autoRun,
    },
    expectStatus: 201,
  });
}

test("mock mode: N-employee DAG task completes, persists artifacts and reuses threads", async () => {
  const h = makeHarness();
  const address = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const health = await requestJson(base, "/api/health");
    assert.equal(health.ok, true);
    assert.equal(health.name, "t3-agent-console");

    const config = await requestJson(base, "/api/config");
    assert.equal(config.mode, "mock");
    assert.equal(config.workspaceRoot, h.workspace);
    assert.equal(config.t3.configured, false);

    const boot = await requestJson(base, "/api/workspace/bootstrap", { method: "POST" });
    assert.ok(boot.created.includes(".agent-flow/employees.json"));
    assert.ok(boot.created.some((p) => p.includes("roles/analyst.md")));
    assert.ok(fs.existsSync(path.join(h.workspace, ".agents/roles/tester.md")));

    const templates = await requestJson(base, "/api/templates");
    assert.deepEqual(templates.templates.map((t) => t.id), ["two-step", "three-step", "four-parallel"]);
    assert.ok(templates.roles.includes("implementer.md"));

    const created = await createTask(base, {
      taskId: "20260101-parallel",
      request: "实现一个并行前后端功能",
      templateId: "four-parallel",
    });
    assert.equal(created.autoRunStarted, true);
    assert.equal(created.task.status, "RUNNING");

    const doneDetail = await waitFor(
      async () => {
        const d = await requestJson(base, "/api/tasks/20260101-parallel");
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "first task DONE" },
    );
    assert.equal(doneDetail.task.progress, 100);
    assert.deepEqual(
      doneDetail.state.steps.map((s) => [s.id, s.status, s.employee]),
      [
        ["analysis", "PASS", "analyst"],
        ["backend", "PASS", "backend-dev"],
        ["frontend", "PASS", "frontend-dev"],
        ["review", "PASS", "reviewer"],
      ],
    );
    for (const step of doneDetail.state.steps) {
      assert.equal(step.attempt, 1);
      for (const artifact of step.artifacts) {
        assert.ok(fs.existsSync(path.join(h.workspace, artifact)), artifact);
      }
    }
    assert.ok(doneDetail.events.some((e) => e.message.includes("首次创建员工线程 analyst")));
    assert.ok(doneDetail.events.some((e) => e.message.includes("任务已完成")));

    const emp1 = await requestJson(base, "/api/employees");
    assert.equal(emp1.validation.valid, true);
    assert.equal(emp1.employees.length, 4);
    const threadIds1 = Object.fromEntries(emp1.employees.map((e) => [e.employee_id, e.threadId]));
    for (const e of emp1.employees) {
      assert.equal(e.status, "active");
      assert.equal(e.last_task_id, "20260101-parallel");
      assert.ok(e.threadId.startsWith("mock:"));
    }

    // Second task reuses the same four employee threads.
    await createTask(base, {
      taskId: "20260101-reuse",
      request: "复用同一批员工线程完成第二个任务",
      templateId: "four-parallel",
    });
    const reuseDetail = await waitFor(
      async () => {
        const d = await requestJson(base, "/api/tasks/20260101-reuse");
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "second task DONE" },
    );
    assert.ok(reuseDetail.events.some((e) => e.message.includes("复用员工线程 analyst")));
    assert.ok(reuseDetail.events.some((e) => e.message.includes("freshContext=true")));
    const emp2 = await requestJson(base, "/api/employees");
    assert.equal(emp2.employees.length, 4);
    for (const e of emp2.employees) {
      assert.equal(e.threadId, threadIds1[e.employee_id], "thread id must stay the same");
      assert.equal(e.last_task_id, "20260101-reuse");
    }

    // Artifact preview is restricted to workspace and returns text content.
    const preview = await requestJson(
      base,
      `/api/file?path=${encodeURIComponent(".agent-flow/20260101-parallel/handoffs/analysis.md")}`,
    );
    assert.equal(preview.path, ".agent-flow/20260101-parallel/handoffs/analysis.md");
    assert.match(preview.content, /模拟产物/);
    await requestJson(base, "/api/file?path=../../etc/passwd", { expectStatus: 403 });

    // Reset a root step with dependents and rerun to DONE.
    const reset = await requestJson(base, "/api/tasks/20260101-parallel/reset", {
      method: "POST",
      body: { step: "analysis", resetDependents: true, resetRetries: true },
    });
    assert.equal(reset.task.status, "RUNNING");
    assert.ok(reset.state.steps.every((s) => s.status === "PENDING"));
    assert.ok(reset.state.history.some((h) => h.result === "RESET"));
    const runRes = await requestJson(base, "/api/tasks/20260101-parallel/run", { method: "POST" });
    assert.equal(runRes.started, true);
    await waitFor(
      async () => {
        const d = await requestJson(base, "/api/tasks/20260101-parallel");
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "rerun DONE" },
    );
    const rerunEmp = await requestJson(base, "/api/employees");
    for (const e of rerunEmp.employees) {
      assert.equal(e.threadId, threadIds1[e.employee_id], "rerun must reuse threads");
    }

    const taskList = await requestJson(base, "/api/tasks");
    assert.equal(taskList.tasks.length, 2);
    assert.ok(taskList.tasks.every((t) => t.status === "DONE"));
  } finally {
    await h.app.close();
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});

test("mock mode: 3-step linear template passes outputs to inputs and creates all artifacts", async () => {
  const h = makeHarness();
  const address = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await requestJson(base, "/api/workspace/bootstrap", { method: "POST" });
    await createTask(base, {
      taskId: "20260101-three",
      request: "设计-实现-测试三步验证",
      templateId: "three-step",
    });
    const detail = await waitFor(
      async () => {
        const d = await requestJson(base, "/api/tasks/20260101-three");
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "three-step DONE" },
    );
    assert.deepEqual(detail.state.steps.map((s) => s.id), ["design", "implement", "test"]);
    assert.ok(fs.existsSync(path.join(h.workspace, ".agent-flow/20260101-three/DESIGN.md")));
    assert.ok(
      fs.existsSync(path.join(h.workspace, ".agent-flow/20260101-three/handoffs/test-report.md")),
    );
    assert.equal(detail.state.plan_employees.tester.role_file, ".agents/roles/tester.md");
  } finally {
    await h.app.close();
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});

class BlockOnceBridge extends MockBridge {
  constructor() {
    super({ delayMs: 5 });
    this.blockedThreads = new Set();
  }

  async wait(args) {
    const res = await super.wait(args);
    const thread = this.threads.get(args.threadId);
    if (thread) {
      const stepId = (String(thread.taskPrompt || "").match(/^- step_id:\s*(.+)$/m) || [])[1] || "?";
      const last = thread.messages[thread.messages.length - 1];
      if (
        !this.blockedThreads.has(args.threadId) &&
        last &&
        last.type === "assistant_message" &&
        last.text.includes("STATUS: PASS")
      ) {
        last.text = `STATUS: BLOCKED\nARTIFACT: NONE\nSUMMARY: 需要人工批准后继续（步骤 ${stepId}）\nNEXT_ACTION: 等待审批`;
        this.blockedThreads.add(args.threadId);
      }
    }
    return res;
  }
}

test("mock mode: employee BLOCKED pauses for approval; approve resumes and reject blocks", async () => {
  const bridge = new BlockOnceBridge();
  const h = makeHarness({ mockBridge: bridge });
  const address = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await requestJson(base, "/api/workspace/bootstrap", { method: "POST" });

    const createPlan = (employee, step, roleFile) => ({
      employees: { [employee]: { name: employee, role_file: roleFile } },
      steps: [
        {
          id: step,
          title: step,
          employee,
          depends_on: [],
          instructions: "do it",
          inputs: [],
          outputs: [`.agent-flow/<task_id>/handoffs/${step}.md`],
          acceptance: ["handoff exists"],
          max_retries: 1,
        },
      ],
    });

    // Approve flow: analysis employee blocks once, approval sends continuation and resumes.
    await requestJson(base, "/api/tasks", {
      method: "POST",
      body: {
        taskId: "20260101-approve",
        request: "approval flow",
        plan: createPlan("analyst", "analysis", ".agents/roles/analyst.md"),
        autoRun: true,
      },
      expectStatus: 201,
    });
    const waiting = await waitFor(
      async () => {
        const d = await requestJson(base, "/api/tasks/20260101-approve");
        return d.task.status === "WAITING_APPROVAL" && !d.running ? d : null;
      },
      { label: "task WAITING_APPROVAL" },
    );
    assert.equal(waiting.state.approval.pending, true);
    assert.equal(waiting.state.approval.step, "analysis");
    assert.match(waiting.state.approval.reason, /BLOCKED/);
    assert.equal(waiting.state.steps[0].status, "RUNNING");
    assert.equal(waiting.state.steps[0].attempt, 1);

    const runWhileWaiting = await fetch(`${base}/api/tasks/20260101-approve/run`, { method: "POST" });
    assert.ok(runWhileWaiting.ok); // starts runner, which will see WAITING_APPROVAL and stop
    await sleep(80);

    const approved = await requestJson(base, "/api/tasks/20260101-approve/approve", {
      method: "POST",
      body: { decision: "approved", note: "同意继续，仅写入任务目录" },
    });
    assert.equal(approved.ok, true);
    assert.equal(approved.resumed, true);
    assert.equal(approved.warning, null);
    const done = await waitFor(
      async () => {
        const d = await requestJson(base, "/api/tasks/20260101-approve");
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "approved task DONE" },
    );
    assert.equal(done.state.steps[0].status, "PASS");
    assert.equal(done.state.steps[0].attempt, 1, "approval continuation should not start a new attempt");
    assert.ok(done.events.some((e) => e.message.includes("审批已批准")));
    assert.ok(done.events.some((e) => e.message.includes("恢复指令")));
    const emp = await requestJson(base, "/api/employees");
    assert.equal(emp.employees.find((e) => e.employee_id === "analyst").status, "active");

    // Reject flow on a different employee/step.
    await requestJson(base, "/api/tasks", {
      method: "POST",
      body: {
        taskId: "20260101-reject",
        request: "reject flow",
        plan: createPlan("reviewer", "review", ".agents/roles/reviewer.md"),
        autoRun: true,
      },
      expectStatus: 201,
    });
    await waitFor(
      async () => {
        const d = await requestJson(base, "/api/tasks/20260101-reject");
        return d.task.status === "WAITING_APPROVAL" && !d.running ? d : null;
      },
      { label: "reject task WAITING_APPROVAL" },
    );
    const rejected = await requestJson(base, "/api/tasks/20260101-reject/approve", {
      method: "POST",
      body: { decision: "rejected", note: "不允许执行" },
    });
    assert.equal(rejected.ok, true);
    assert.equal(rejected.resumed, false);
    const blocked = await requestJson(base, "/api/tasks/20260101-reject");
    assert.equal(blocked.task.status, "BLOCKED");
    assert.equal(blocked.state.steps[0].status, "BLOCKED");
    assert.equal(blocked.state.approval.decision, "rejected");
    assert.match(blocked.task.last_error, /approval rejected/);
    const blockedRun = await fetch(`${base}/api/tasks/20260101-reject/run`, { method: "POST" });
    assert.ok(blockedRun.ok);
  } finally {
    await h.app.close();
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});

test("API validation: rejects bad task id, missing request, invalid plan, missing task/file", async () => {
  const h = makeHarness();
  const address = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const badId = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "../evil",
        request: "x",
        plan: { steps: [{ id: "a", employee: "x" }] },
      }),
    });
    assert.equal(badId.status, 400);

    const noRequest = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "20260101-x", request: "", plan: { steps: [] } }),
    });
    assert.equal(noRequest.status, 400);

    const badPlan = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "20260101-cycle",
        request: "cycle",
        plan: {
          steps: [
            { id: "a", employee: "x", depends_on: ["b"] },
            { id: "b", employee: "y", depends_on: ["a"] },
          ],
        },
      }),
    });
    assert.equal(badPlan.status, 400);
    const badPlanBody = await badPlan.json();
    assert.match(badPlanBody.error, /环/);
    assert.equal(fs.existsSync(path.join(h.workspace, ".agent-flow/20260101-cycle")), false);

    const missing = await fetch(`${base}/api/tasks/nope`);
    assert.equal(missing.status, 404);
    const missingFile = await fetch(`${base}/api/file?path=.agent-flow/nope.txt`);
    assert.equal(missingFile.status, 404);
    const escape = await fetch(`${base}/api/file?path=${encodeURIComponent("/etc/passwd")}`);
    assert.equal(escape.status, 403);
  } finally {
    await h.app.close();
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});
