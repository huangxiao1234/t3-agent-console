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

    // Workspace custom templates/roles are merged without touching the tracked
    // built-in templates/plans.json or assets/roles/.
    fs.mkdirSync(path.join(h.workspace, ".agents/templates"), { recursive: true });
    fs.writeFileSync(
      path.join(h.workspace, ".agents/templates/plans.json"),
      JSON.stringify({
        templates: [
          {
            id: "custom-demo",
            name: "自定义模板",
            description: "工作区自定义模板测试",
            plan: {
              employees: { a: { name: "A", role_file: ".agents/roles/analyst.md" } },
              steps: [{ id: "s1", title: "步骤1", employee: "a", depends_on: [], outputs: [] }],
            },
          },
        ],
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(h.workspace, ".agents/roles/custom-role.md"), "# custom\n", "utf8");
    const templates = await requestJson(base, "/api/templates");
    assert.deepEqual(templates.templates.map((t) => t.id), [
      "two-step",
      "three-step",
      "four-parallel",
      "custom-demo",
    ]);
    assert.deepEqual(templates.custom_templates, ["custom-demo"]);
    assert.ok(templates.roles.includes("implementer.md"));
    assert.ok(templates.roles.includes("custom-role.md"));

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

class ConcurrencyBridge extends MockBridge {
  constructor(options = {}) {
    super({ delayMs: options.delayMs ?? 80 });
    this.barrier = options.barrier || null;
    this.barrierWaiters = [];
    this.barrierReleased = false;
    this.delayForStep = options.delayForStep || null;
    this.threadInfo = new Map();
    this.activeThreads = new Set();
    this.activeStepIds = new Set();
    this.activeByEmployee = new Map();
    this.maxConcurrent = 0;
    this.maxConcurrentAnalysis = 0;
    this.maxConcurrentByEmployee = new Map();
  }

  track(threadId, message) {
    const stepId = (String(message || "").match(/^- step_id:\s*(.+)$/m) || [])[1] || "?";
    const employee = (String(message || "").match(/^你是员工\s+([^（(\s]+)/m) || [])[1] || threadId;
    this.threadInfo.set(threadId, { stepId: stepId.trim(), employee });
  }

  async launch(args) {
    const res = await super.launch(args);
    this.track(res.threadId, args.message);
    return res;
  }

  async send(args) {
    const res = await super.send(args);
    this.track(args.threadId, args.message);
    return res;
  }

  async waitAtBarrier(info) {
    const barrier = this.barrier;
    if (!barrier || this.barrierReleased) return;
    const stepId = String(info.stepId || "");
    const match =
      (Array.isArray(barrier.stepIds) && barrier.stepIds.includes(stepId)) ||
      (typeof barrier.prefix === "string" && stepId.startsWith(barrier.prefix));
    if (!match) return;
    await new Promise((resolve) => {
      this.barrierWaiters.push(resolve);
      if (this.barrierWaiters.length >= (barrier.count || 2)) {
        this.barrierReleased = true;
        for (const release of this.barrierWaiters.splice(0)) release();
      } else {
        const timer = setTimeout(() => {
          this.barrierReleased = true;
          for (const release of this.barrierWaiters.splice(0)) release();
        }, barrier.timeoutMs || 20000);
        if (timer.unref) timer.unref();
      }
    });
  }

  async wait(args) {
    const info = this.threadInfo.get(args.threadId) || { employee: args.threadId, stepId: args.threadId };
    this.activeThreads.add(args.threadId);
    this.activeStepIds.add(info.stepId);
    this.maxConcurrent = Math.max(this.maxConcurrent, this.activeThreads.size);
    const analysisCount = [...this.activeStepIds].filter((id) => String(id).startsWith("analysis-")).length;
    this.maxConcurrentAnalysis = Math.max(this.maxConcurrentAnalysis, analysisCount);
    const empCount = (this.activeByEmployee.get(info.employee) || 0) + 1;
    this.activeByEmployee.set(info.employee, empCount);
    this.maxConcurrentByEmployee.set(
      info.employee,
      Math.max(this.maxConcurrentByEmployee.get(info.employee) || 0, empCount),
    );
    try {
      await this.waitAtBarrier(info);
      const extra = this.delayForStep ? Number(this.delayForStep(info) || 0) : 0;
      if (extra > 0) await sleep(extra);
      return await super.wait(args);
    } finally {
      this.activeThreads.delete(args.threadId);
      this.activeStepIds.delete(info.stepId);
      this.activeByEmployee.set(info.employee, Math.max(0, empCount - 1));
    }
  }
}

test("mock mode: different employees run in parallel and fan-in waits for all", async () => {
  // Use a deterministic barrier so all six workers overlap without depending on
  // Python engine startup timing on slower CI runners.
  const bridge = new ConcurrencyBridge({
    delayMs: 5,
    barrier: { prefix: "s-dim", count: 6 },
  });
  const h = makeHarness({ mockBridge: bridge });
  const address = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await requestJson(base, "/api/workspace/bootstrap", { method: "POST" });
    const dims = Array.from({ length: 6 }, (_, i) => `dim${i + 1}`);
    const employees = {};
    for (const id of dims) employees[id] = { name: id, role_file: ".agents/roles/analyst.md" };
    employees.reviewer = { name: "评审员", role_file: ".agents/roles/reviewer.md" };
    const steps = dims.map((id) => ({
      id: `s-${id}`,
      title: `分析 ${id}`,
      employee: id,
      depends_on: [],
      instructions: `分析 ${id}`,
      inputs: [],
      outputs: [`.agent-flow/<task_id>/handoffs/${id}.md`],
      acceptance: ["handoff exists"],
      max_retries: 1,
    }));
    steps.push({
      id: "summary",
      title: "汇总",
      employee: "reviewer",
      depends_on: dims.map((id) => `s-${id}`),
      instructions: "汇总所有维度",
      inputs: [],
      outputs: [".agent-flow/<task_id>/handoffs/summary.md"],
      acceptance: ["summary exists"],
      max_retries: 1,
    });
    await requestJson(base, "/api/tasks", {
      method: "POST",
      body: {
        taskId: "20260101-parallel-employees",
        request: "六维度并行分析后汇总",
        plan: { employees, steps },
        autoRun: true,
      },
      expectStatus: 201,
    });
    const detail = await waitFor(
      async () => {
        const d = await requestJson(base, "/api/tasks/20260101-parallel-employees");
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "parallel task DONE", timeout: 20000 },
    );
    assert.equal(detail.task.progress, 100);
    assert.equal(bridge.maxConcurrent, 6, "all six dimension analysts must overlap");
    for (const id of dims) {
      assert.equal(bridge.maxConcurrentByEmployee.get(id), 1);
    }
    for (const step of detail.state.steps) {
      assert.equal(step.status, "PASS", step.id);
      assert.equal(step.attempt, 1, step.id);
      for (const artifact of step.artifacts) {
        assert.ok(fs.existsSync(path.join(h.workspace, artifact)), artifact);
      }
    }
    assert.equal(detail.state.steps.at(-1).id, "summary");
    assert.equal(detail.state.steps.at(-1).status, "PASS");
    const emp = await requestJson(base, "/api/employees");
    assert.equal(emp.validation.valid, true);
    assert.equal(emp.employees.length, dims.length + 1);
  } finally {
    await h.app.close();
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});

test("mock mode: ready steps for the same employee remain serialized", async () => {
  const bridge = new ConcurrencyBridge({
    delayMs: 40,
    barrier: { stepIds: ["a1", "b1"], count: 2 },
  });
  const h = makeHarness({ mockBridge: bridge });
  const address = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await requestJson(base, "/api/workspace/bootstrap", { method: "POST" });
    const plan = {
      employees: {
        a: { name: "员工A", role_file: ".agents/roles/analyst.md" },
        b: { name: "员工B", role_file: ".agents/roles/implementer.md" },
      },
      steps: [
        {
          id: "a1",
          title: "A1",
          employee: "a",
          depends_on: [],
          outputs: [".agent-flow/<task_id>/handoffs/a1.md"],
          max_retries: 1,
        },
        {
          id: "a2",
          title: "A2",
          employee: "a",
          depends_on: [],
          outputs: [".agent-flow/<task_id>/handoffs/a2.md"],
          max_retries: 1,
        },
        {
          id: "b1",
          title: "B1",
          employee: "b",
          depends_on: [],
          outputs: [".agent-flow/<task_id>/handoffs/b1.md"],
          max_retries: 1,
        },
      ],
    };
    await requestJson(base, "/api/tasks", {
      method: "POST",
      body: {
        taskId: "20260101-same-employee",
        request: "同员工串行、不同员工并行",
        plan,
        autoRun: true,
      },
      expectStatus: 201,
    });
    const detail = await waitFor(
      async () => {
        const d = await requestJson(base, "/api/tasks/20260101-same-employee");
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "same-employee task DONE", timeout: 10000 },
    );
    assert.equal(detail.state.steps.every((s) => s.status === "PASS"), true);
    assert.equal(bridge.maxConcurrentByEmployee.get("a"), 1, "same employee must not run in parallel");
    assert.ok(bridge.maxConcurrent >= 2, "different employees should overlap");
    const starts = detail.events
      .filter((e) => e.message.startsWith("开始步骤 a"))
      .map((e) => e.message.match(/开始步骤 (a\d)/)?.[1]);
    assert.deepEqual(starts, ["a1", "a2"]);
    const emp = await requestJson(base, "/api/employees");
    const a = emp.employees.find((e) => e.employee_id === "a");
    const b = emp.employees.find((e) => e.employee_id === "b");
    assert.equal(a.status, "active");
    assert.equal(b.status, "active");
    assert.ok(a.threadId && b.threadId && a.threadId !== b.threadId);
  } finally {
    await h.app.close();
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});

test("mock mode: 10 parallel analysts, serial verifier chain and synthesis", async () => {
  const bridge = new ConcurrencyBridge({
    delayMs: 5,
    delayForStep: (info) => (String(info.stepId || "").startsWith("analysis-") ? 700 : 0),
  });
  const h = makeHarness({ mockBridge: bridge });
  const address = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await requestJson(base, "/api/workspace/bootstrap", { method: "POST" });
    const taskId = "20260101-10p";
    const employeeIds = Array.from({ length: 10 }, (_, i) => `a${i + 1}`);
    const employees = {};
    for (const id of employeeIds) employees[id] = { name: id, role_file: ".agents/roles/analyst.md" };
    employees.verifier = { name: "验证员", role_file: ".agents/roles/tester.md" };
    employees.reviewer = { name: "评审员", role_file: ".agents/roles/reviewer.md" };
    const steps = [];
    for (let i = 1; i <= 10; i += 1) {
      const n = String(i).padStart(2, "0");
      steps.push({
        id: `analysis-${n}`,
        title: `分析 ${n}`,
        employee: `a${i}`,
        depends_on: [],
        instructions: `分析 ${n}`,
        inputs: [],
        outputs: [`.agent-flow/${taskId}/handoffs/analysis-${n}.md`],
        acceptance: ["analysis exists"],
        max_retries: 1,
      });
    }
    for (let i = 1; i <= 10; i += 1) {
      const n = String(i).padStart(2, "0");
      steps.push({
        id: `verify-${n}`,
        title: `验证 ${n}`,
        employee: "verifier",
        depends_on: [`analysis-${n}`, ...(i > 1 ? [`verify-${String(i - 1).padStart(2, "0")}`] : [])],
        instructions: `验证 ${n}`,
        inputs: [],
        outputs: [`.agent-flow/${taskId}/verification/${n}.md`],
        acceptance: ["verify exists"],
        max_retries: 1,
      });
    }
    steps.push({
      id: "synthesis",
      title: "汇总",
      employee: "reviewer",
      depends_on: Array.from({ length: 10 }, (_, i) => `verify-${String(i + 1).padStart(2, "0")}`),
      instructions: "汇总",
      inputs: [],
      outputs: [`.agent-flow/${taskId}/FINAL-REPORT.md`],
      acceptance: ["final exists"],
      max_retries: 1,
    });
    const plan = { description: "generic 10 parallel + serial verification", employees, steps };
    const created = await requestJson(base, "/api/tasks", {
      method: "POST",
      body: { taskId, request: "并行分析 + 串行验证 + 汇总", maxRetries: 2, plan, autoRun: true },
      expectStatus: 201,
    });
    assert.equal(created.autoRunStarted, true);
    assert.equal(created.task.status, "RUNNING");
    const detail = await waitFor(
      async () => {
        const d = await requestJson(base, `/api/tasks/${taskId}`);
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "10-parallel task DONE", timeout: 20000 },
    );
    assert.equal(detail.state.steps.length, 21);
    assert.equal(
      detail.state.steps.every((s) => s.status === "PASS" && s.attempt === 1),
      true,
      detail.state.steps.filter((s) => s.status !== "PASS" || s.attempt !== 1).map((s) => `${s.id}:${s.status}:${s.attempt}`).join(","),
    );
    assert.equal(bridge.maxConcurrentAnalysis, 10, "all ten analysts must overlap");
    assert.equal(bridge.maxConcurrentByEmployee.get("verifier"), 1, "verifier steps must be serial");
    assert.equal(bridge.maxConcurrentByEmployee.get("reviewer"), 1);
    const verifyStarts = detail.events
      .filter((e) => e.message.startsWith("开始步骤 verify-"))
      .map((e) => (e.message.match(/^开始步骤 (verify-[^(（]+)/) || [])[1]?.trim());
    assert.deepEqual(
      verifyStarts,
      Array.from({ length: 10 }, (_, i) => `verify-${String(i + 1).padStart(2, "0")}`),
    );
    assert.ok(fs.existsSync(path.join(h.workspace, `.agent-flow/${taskId}/FINAL-REPORT.md`)));
    assert.ok(fs.existsSync(path.join(h.workspace, `.agent-flow/${taskId}/handoffs/analysis-01.md`)));
    assert.ok(fs.existsSync(path.join(h.workspace, `.agent-flow/${taskId}/verification/10.md`)));
    const emp = await requestJson(base, "/api/employees");
    assert.equal(emp.validation.valid, true);
    assert.equal(emp.employees.length, 12);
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
