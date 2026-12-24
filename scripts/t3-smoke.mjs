#!/usr/bin/env node
// Live smoke test against a real T3 Code MCP endpoint.
// Default: skipped. Enable with AGENT_CONSOLE_LIVE_T3=1 and run from a T3 Code
// thread so T3_ACP_MCP_ENDPOINT / T3_ACP_MCP_AUTHORIZATION are inherited.
//
// This script creates real employee threads and consumes model calls. It uses an
// isolated temporary workspace by default and never prints the MCP token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsoleServer } from "../server.mjs";
import { T3Bridge } from "../lib/t3-bridge.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TIMEOUT_MS = Number(process.env.AGENT_CONSOLE_SMOKE_TIMEOUT_MS || 180000);
const ENABLED = process.env.AGENT_CONSOLE_LIVE_T3 === "1";
const KEEP = process.env.AGENT_CONSOLE_SMOKE_KEEP === "1";

const ROLE_MD = `# Smoke Worker

你是用于控制台真实 T3 冒烟验证的临时员工。严格遵守以下规则：

- 只完成当前步骤要求的最小工作，不访问工作区外文件，不修改 STATE.json、员工注册表或框架文件。
- 必须真实写入步骤要求的输出文件，然后严格按四行协议回复，总长度不超过 200 字，不要输出额外解释：
  STATUS: PASS | FAIL | BLOCKED
  ARTIFACT: <主要输出文件路径；没有写 NONE>
  SUMMARY: <简短结论>
  NEXT_ACTION: <下一步建议>
- 审批流程：如果步骤要求先请求审批，并且你当前收到的消息不是以“用户已批准审批请求”开头，则不要写文件，直接回复 STATUS: BLOCKED / ARTIFACT: NONE / SUMMARY: 等待人工审批 / NEXT_ACTION: 等待批准。收到以“用户已批准审批请求”开头的恢复消息后，再执行步骤并写入文件。
`;

function args() {
  const out = { report: process.env.AGENT_CONSOLE_SMOKE_REPORT || "" };
  for (let i = 2; i < process.argv.length; i += 1) {
    const token = process.argv[i];
    if (token === "--report" && process.argv[i + 1]) {
      out.report = process.argv[i + 1];
      i += 1;
    } else if (token === "--keep") {
      out.keep = true;
    }
  }
  return out;
}

async function waitFor(fn, { timeout = TIMEOUT_MS, interval = 300, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
      last = null;
    } catch (error) {
      last = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${last.message}` : ""}`);
}

function createApi(port) {
  return async function api(route, { method = "GET", body } = {}) {
    const res = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    return { status: res.status, ok: res.ok, data };
  };
}

async function main() {
  const opts = args();
  if (!ENABLED) {
    console.log(
      JSON.stringify(
        {
          skipped: true,
          reason: "设置 AGENT_CONSOLE_LIVE_T3=1 后在 T3 Code 线程终端运行，才会创建真实员工线程并调用模型",
        },
        null,
        2,
      ),
    );
    return 0;
  }
  if (!process.env.T3_ACP_MCP_ENDPOINT || !process.env.T3_ACP_MCP_AUTHORIZATION) {
    console.error("缺少 T3_ACP_MCP_ENDPOINT 或 T3_ACP_MCP_AUTHORIZATION；请在 T3 Code 线程环境中运行");
    return 2;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-live-smoke-"));
  const workspace = path.join(tmp, "workspace");
  const dataDir = path.join(tmp, "data");
  const report = {
    ok: false,
    live: true,
    startedAt: new Date().toISOString(),
    environment: {
      serverVersion: null,
      environmentId: null,
      currentThreadId: null,
      projectId: null,
    },
    workspaceKept: false,
    cases: [],
    notCovered: [
      "真实 parent_not_active 恢复：需要父线程 run 失活后重新激活，未在单次脚本内人为制造；由 tests/approval-recovery.test.mjs 与 tests/parent-recovery.test.mjs 覆盖",
    ],
  };

  const app = createConsoleServer({
    dataDir,
    env: {
      ...process.env,
      AGENT_CONSOLE_MODE: "t3",
      AGENT_FLOW_WORKSPACE: workspace,
      AGENT_CONSOLE_STEP_TIMEOUT_MS: String(TIMEOUT_MS),
      AGENT_CONSOLE_PARENT_RETRY_MS: "2000",
    },
  });
  const liveBridge = new T3Bridge({
    endpoint: process.env.T3_ACP_MCP_ENDPOINT,
    authorization: process.env.T3_ACP_MCP_AUTHORIZATION,
    projectId: process.env.T3_PROJECT_ID || "",
    environmentId: process.env.T3_ENVIRONMENT_ID || "",
  });

  let port = 0;
  let api = null;
  const runCase = async (id, fn) => {
    const started = Date.now();
    try {
      const evidence = await fn();
      const item = { id, status: "PASS", durationMs: Date.now() - started, evidence };
      report.cases.push(item);
      console.log(`PASS ${id} (${item.durationMs}ms)`);
      return item;
    } catch (error) {
      const item = {
        id,
        status: "FAIL",
        durationMs: Date.now() - started,
        error: error.message,
      };
      report.cases.push(item);
      console.error(`FAIL ${id}: ${error.message}`);
      return item;
    }
  };

  let single = null;
  let singlePlan = null;
  let singleThreadId = "";
  let singleTaskId = "live-single";
  let singleStepId = "handoff";

  const waitTask = async (taskId, predicate, label, timeout = TIMEOUT_MS) =>
    waitFor(
      async () => {
        const res = await api(`tasks/${encodeURIComponent(taskId)}`);
        if (!res.ok) return null;
        const d = res.data;
        return predicate(d) ? d : null;
      },
      { timeout, interval: 400, label },
    );

  const waitDone = async (taskId, label) => {
    const d = await waitTask(
      taskId,
      (item) => !item.running && ["DONE", "BLOCKED"].includes(item.task.status),
      label,
    );
    if (d.task.status !== "DONE") {
      const steps = (d.state.steps || [])
        .map((s) => `${s.id}:${s.status}${s.summary ? `(${String(s.summary).slice(0, 180)})` : ""}`)
        .join("; ");
      const events = (d.events || [])
        .slice(-6)
        .map((e) => String(e.message || ""))
        .join(" | ");
      throw new Error(
        `task ${taskId} ended ${d.task.status}: ${d.task.last_error || "(no last_error)"}; steps=${steps}; events=${events}`,
      );
    }
    return d;
  };

  try {
    const address = await app.listen(0, "127.0.0.1");
    port = address.port;
    api = createApi(port);

    await runCase("connection", async () => {
      const res = await api("t3/test", { method: "POST" });
      if (!res.ok) throw new Error(`t3/test failed: ${res.status} ${JSON.stringify(res.data)}`);
      const info = res.data;
      report.environment = {
        serverVersion: info.serverVersion || null,
        environmentId: info.environmentId || null,
        currentThreadId: info.currentThreadId || null,
        projectId: info.projectId || null,
      };
      if (!info.ok || !info.environmentId) throw new Error("T3 连接信息不完整");
      return {
        serverVersion: info.serverVersion || null,
        environmentId: info.environmentId || null,
        currentThreadId: info.currentThreadId || null,
        projectId: info.projectId || null,
        label: info.label || null,
      };
    });

    await runCase("bootstrap", async () => {
      const res = await api("workspace/bootstrap", { method: "POST", body: {} });
      if (!res.ok) throw new Error(`bootstrap failed: ${res.status}`);
      fs.writeFileSync(
        path.join(workspace, ".agents", "roles", "smoke-worker.md"),
        ROLE_MD,
        "utf8",
      );
      return { created: res.data.created, roleFile: ".agents/roles/smoke-worker.md" };
    });

    singlePlan = {
      employees: {
        "smoke-worker": { name: "冒烟员工", role_file: ".agents/roles/smoke-worker.md" },
      },
      steps: [
        {
          id: singleStepId,
          title: "真实 T3 单步交接",
          employee: "smoke-worker",
          depends_on: [],
          instructions: `在工作区写入文件 .agent-flow/${singleTaskId}/handoffs/single.md，内容为一行 live-t3-single-ok。不要读取或修改其他文件。完成后严格按四行协议回复，ARTIFACT 填该文件路径，SUMMARY 以 live-t3-single-ok 结尾。`,
          inputs: [],
          outputs: [`.agent-flow/${singleTaskId}/handoffs/single.md`],
          acceptance: ["文件存在且包含 live-t3-single-ok"],
          max_retries: 0,
        },
      ],
    };

    const singleCase = await runCase("single-step-real-handoff", async () => {
      const created = await api("tasks", {
        method: "POST",
        body: {
          taskId: singleTaskId,
          request: "真实 T3 单步冒烟",
          plan: singlePlan,
          maxRetries: 0,
          autoRun: true,
        },
      });
      if (created.status !== 201) {
        throw new Error(`create task failed: ${created.status} ${JSON.stringify(created.data)}`);
      }
      const done = await waitDone(singleTaskId, "single task DONE");
      const step = done.state.steps[0];
      if (step.status !== "PASS" || step.attempt !== 1) {
        throw new Error(`unexpected step state: ${step.status} attempt=${step.attempt} ${step.summary || ""}`);
      }
      const artifact = path.join(workspace, `.agent-flow/${singleTaskId}/handoffs/single.md`);
      if (!fs.existsSync(artifact) || !fs.readFileSync(artifact, "utf8").includes("live-t3-single-ok")) {
        throw new Error("single-step artifact missing expected marker");
      }
      if (!step.dispatch_id) throw new Error("state step has no dispatch_id");
      const dispatchFile = path.join(
        workspace,
        `.agent-flow/${singleTaskId}/dispatch-${singleStepId}.json`,
      );
      if (!fs.existsSync(dispatchFile)) throw new Error("dispatch sidecar missing");
      const dispatch = JSON.parse(fs.readFileSync(dispatchFile, "utf8"));
      if (dispatch.dispatch_id !== step.dispatch_id || dispatch.status !== "finished") {
        throw new Error(`dispatch sidecar mismatch: status=${dispatch.status}`);
      }
      const emp = await api("employees");
      const entry = emp.data.employees.find((e) => e.employee_id === "smoke-worker");
      if (!entry || !entry.threadId) throw new Error("employee thread not registered");
      singleThreadId = entry.threadId;
      single = { taskId: singleTaskId, threadId: singleThreadId, stepId: singleStepId };
      return {
        taskId: singleTaskId,
        stepStatus: step.status,
        attempt: step.attempt,
        dispatchId: step.dispatch_id,
        artifact: `.agent-flow/${singleTaskId}/handoffs/single.md`,
        artifactBytes: fs.statSync(artifact).size,
        threadId: singleThreadId,
        link: entry.link || null,
      };
    });

    if (single) {
      await runCase("thread-read-shape", async () => {
        const readRes = await liveBridge.read({ threadId: single.threadId });
        const items = Array.isArray(readRes.items) ? readRes.items : [];
        const assistants = items.filter((i) => i?.type === "assistant_message");
        const sample = assistants[assistants.length - 1] || null;
        const hasNumericPosition =
          assistants.length > 0 && assistants.every((a) => Number.isFinite(a?.position));
        return {
          rawKeys: Object.keys(readRes.raw || {}),
          itemCount: items.length,
          assistantCount: assistants.length,
          sampleAssistantKeys: sample ? Object.keys(sample) : [],
          allAssistantsHaveNumericPosition: hasNumericPosition,
          protocolOk: Boolean(readRes.protocol?.ok),
          protocolStatus: readRes.protocol?.status || null,
        };
      });
    }

    await runCase("cross-task-thread-reuse", async () => {
      const taskId = "live-reuse";
      const beforeEmp = await api("employees");
      const beforeEntry = beforeEmp.data.employees.find((e) => e.employee_id === "smoke-worker");
      const threadBefore = beforeEntry?.threadId || "";
      const plan = {
        employees: {
          "smoke-worker": { name: "冒烟员工", role_file: ".agents/roles/smoke-worker.md" },
        },
        steps: [
          {
            id: "reuse",
            title: "真实 T3 跨任务复用",
            employee: "smoke-worker",
            depends_on: [],
            instructions: `在工作区写入文件 .agent-flow/${taskId}/handoffs/reuse.md，内容为一行 live-t3-reuse-ok。不要读取或修改其他文件。完成后严格按四行协议回复，ARTIFACT 填该文件路径，SUMMARY 以 live-t3-reuse-ok 结尾。`,
            inputs: [],
            outputs: [`.agent-flow/${taskId}/handoffs/reuse.md`],
            acceptance: ["文件存在且包含 live-t3-reuse-ok"],
            max_retries: 0,
          },
        ],
      };
      const created = await api("tasks", {
        method: "POST",
        body: { taskId, request: "真实 T3 跨任务复用冒烟", plan, maxRetries: 0, autoRun: true },
      });
      if (created.status !== 201) throw new Error(`create task failed: ${created.status}`);
      const done = await waitDone(taskId, "reuse task DONE");
      if (done.state.steps[0].status !== "PASS") throw new Error("reuse step not PASS");
      const artifact = path.join(workspace, `.agent-flow/${taskId}/handoffs/reuse.md`);
      if (!fs.existsSync(artifact) || !fs.readFileSync(artifact, "utf8").includes("live-t3-reuse-ok")) {
        throw new Error("reuse artifact missing expected marker");
      }
      const emp = await api("employees");
      const entry = emp.data.employees.find((e) => e.employee_id === "smoke-worker");
      if (!entry) throw new Error("employee entry missing");
      const expectedThread = singleThreadId || threadBefore;
      if (expectedThread && entry.threadId !== expectedThread) {
        throw new Error(`thread was not reused: ${expectedThread} -> ${entry.threadId}`);
      }
      if (entry.last_task_id !== taskId) throw new Error("last_task_id not updated to reuse task");
      const events = fs.readFileSync(
        path.join(workspace, `.agent-flow/${taskId}/console-events.jsonl`),
        "utf8",
      );
      if (!events.includes("复用员工线程 smoke-worker")) {
        throw new Error("reuse event missing");
      }
      return {
        taskId,
        threadId: entry.threadId,
        threadIdBefore: threadBefore || null,
        threadReused: expectedThread ? entry.threadId === expectedThread : null,
        lastTaskId: entry.last_task_id,
        artifact: `.agent-flow/${taskId}/handoffs/reuse.md`,
      };
    });

    const pauseCase = await runCase("pause-then-reuse-must-block-resume", async () => {
      const taskA = "live-pause-a";
      const taskB = "live-pause-b";
      const employee = "smoke-pauser";
      const planA = {
        employees: { [employee]: { name: "暂停测试员工", role_file: ".agents/roles/smoke-worker.md" } },
        steps: [
          {
            id: "pause-a",
            title: "暂停归属测试 A",
            employee,
            depends_on: [],
            instructions: `在工作区写入文件 .agent-flow/${taskA}/handoffs/pause-a.md，内容为一行 live-t3-pause-a。不要读取或修改其他文件。完成后严格按四行协议回复，ARTIFACT 填该文件路径，SUMMARY 必须包含 live-t3-pause-a。`,
            inputs: [],
            outputs: [`.agent-flow/${taskA}/handoffs/pause-a.md`],
            acceptance: ["文件存在且包含 live-t3-pause-a"],
            max_retries: 0,
          },
        ],
      };
      const created = await api("tasks", {
        method: "POST",
        body: { taskId: taskA, request: "暂停后归属保护冒烟 A", plan: planA, maxRetries: 0, autoRun: true },
      });
      if (created.status !== 201) throw new Error(`create task A failed: ${created.status}`);

      await waitFor(
        async () => {
          const res = await api(`tasks/${taskA}/events`);
          const events = res.data?.events || [];
          return events.some((e) => String(e.message || "").includes(`首次创建员工线程 ${employee}`));
        },
        { timeout: 60000, interval: 80, label: "task A dispatch event" },
      );
      await api(`tasks/${taskA}/stop`, { method: "POST" });
      const paused = await waitTask(
        taskA,
        (d) => !d.running,
        "task A runner idle after stop",
        60000,
      );
      const stepA = paused.state.steps[0];
      if (stepA.status !== "RUNNING") {
        return {
          skipped: true,
          reason: `task A finished before stop took effect (status=${stepA.status})`,
        };
      }
      const empAfterA = await api("employees");
      const entryA = empAfterA.data.employees.find((e) => e.employee_id === employee);
      if (!entryA?.threadId) throw new Error("pauser thread missing");

      await waitFor(
        async () => {
          const readRes = await liveBridge.read({ threadId: entryA.threadId });
          return String(readRes.lastAssistantText || "").includes("live-t3-pause-a");
        },
        { timeout: TIMEOUT_MS, interval: 2000, label: "task A remote reply on thread" },
      );
      await sleep(800);

      const planB = {
        employees: { [employee]: { name: "暂停测试员工", role_file: ".agents/roles/smoke-worker.md" } },
        steps: [
          {
            id: "pause-b",
            title: "暂停归属测试 B",
            employee,
            depends_on: [],
            instructions: `在工作区写入文件 .agent-flow/${taskB}/handoffs/pause-b.md，内容为一行 live-t3-pause-b。不要读取或修改其他文件。完成后严格按四行协议回复，ARTIFACT 填该文件路径，SUMMARY 必须包含 live-t3-pause-b。`,
            inputs: [],
            outputs: [`.agent-flow/${taskB}/handoffs/pause-b.md`],
            acceptance: ["文件存在且包含 live-t3-pause-b"],
            max_retries: 0,
          },
        ],
      };
      const createdB = await api("tasks", {
        method: "POST",
        body: { taskId: taskB, request: "暂停后归属保护冒烟 B", plan: planB, maxRetries: 0, autoRun: true },
      });
      if (createdB.status !== 201) throw new Error(`create task B failed: ${createdB.status}`);
      const doneB = await waitDone(taskB, "task B DONE");
      if (doneB.state.steps[0].status !== "PASS") throw new Error("task B not PASS");

      await api(`tasks/${taskA}/run`, { method: "POST" });
      const resumedA = await waitTask(
        taskA,
        (d) => d.task.status === "BLOCKED" && !d.running,
        "task A BLOCKED by ownership guard",
        60000,
      );
      const resumedStepA = resumedA.state.steps[0];
      if (resumedStepA.status !== "BLOCKED") {
        throw new Error(`task A step status is ${resumedStepA.status}, expected BLOCKED`);
      }
      if (!/核对|最近用于任务|无法确认/.test(String(resumedA.task.last_error || ""))) {
        throw new Error(`task A last_error does not explain ownership conflict: ${resumedA.task.last_error}`);
      }
      if (resumedA.state.history.some((h) => h.step_id === "pause-a" && h.result === "PASS")) {
        throw new Error("task A recorded a PASS from another task's reply");
      }
      return {
        taskA,
        taskB,
        pausedStepStatus: stepA.status,
        threadId: entryA.threadId,
        taskBStatus: doneB.task.status,
        resumedTaskStatus: resumedA.task.status,
        resumedStepStatus: resumedStepA.status,
        lastError: resumedA.task.last_error,
      };
    });

    if (single) {
      await runCase("plan-replace-cascade", async () => {
        const before = await api(`tasks/${singleTaskId}`);
        if (before.data.task.status !== "DONE") {
          throw new Error(`single task is not DONE before replace: ${before.data.task.status}`);
        }
        const plan2 = JSON.parse(JSON.stringify(singlePlan));
        plan2.steps[0].context_policy = "checkpoint";
        const replaced = await api(`tasks/${singleTaskId}/plan`, {
          method: "PUT",
          body: { plan: plan2 },
        });
        if (replaced.status !== 200) {
          throw new Error(`plan replace failed: ${replaced.status} ${JSON.stringify(replaced.data)}`);
        }
        const state = replaced.data.state;
        const step = state.steps.find((s) => s.id === singleStepId);
        if (state.plan_version !== 2) throw new Error(`plan_version=${state.plan_version}`);
        if (step.status !== "PENDING") throw new Error(`changed step status=${step.status}`);
        if (step.context_policy !== "checkpoint") throw new Error("context_policy not saved");
        const history = state.plan_history.at(-1);
        if (!history.changed_step_ids.includes(singleStepId)) {
          throw new Error("plan_history missing changed_step_ids");
        }
        if (!state.history.some((h) => h.step_id === singleStepId && h.result === "RESET")) {
          throw new Error("state history missing RESET entry");
        }
        return {
          taskId: singleTaskId,
          planVersion: state.plan_version,
          stepStatus: step.status,
          contextPolicy: step.context_policy,
          changedStepIds: history.changed_step_ids,
          invalidatedStepIds: history.invalidated_step_ids,
          preservedStepIds: history.preserved_step_ids,
        };
      });
    }

    await runCase("approval-continuation", async () => {
      const taskId = "live-approval";
      const employee = "smoke-approver";
      const artifactRel = `.agent-flow/${taskId}/handoffs/approval.md`;
      const plan = {
        employees: { [employee]: { name: "审批测试员工", role_file: ".agents/roles/smoke-worker.md" } },
        steps: [
          {
            id: "approval",
            title: "真实 T3 审批续发",
            employee,
            depends_on: [],
            instructions: `这是审批流程冒烟步骤：按角色规范先返回 BLOCKED 等待人工批准，本轮不要写文件。收到批准恢复消息后，在工作区写入文件 ${artifactRel}，内容为一行 live-t3-approval-ok，然后以 PASS 回传，ARTIFACT 填该文件路径，SUMMARY 以 live-t3-approval-ok 结尾。`,
            inputs: [],
            outputs: [artifactRel],
            acceptance: ["文件存在且包含 live-t3-approval-ok"],
            max_retries: 0,
          },
        ],
      };
      const created = await api("tasks", {
        method: "POST",
        body: { taskId, request: "真实 T3 审批续发冒烟", plan, maxRetries: 0, autoRun: true },
      });
      if (created.status !== 201) throw new Error(`create approval task failed: ${created.status}`);
      const waiting = await waitTask(
        taskId,
        (d) => d.task.status === "WAITING_APPROVAL" && !d.running,
        "approval task WAITING_APPROVAL",
        120000,
      );
      if (waiting.state.steps[0].status !== "RUNNING") {
        throw new Error(`waiting step status=${waiting.state.steps[0].status}`);
      }
      const approved = await api(`tasks/${taskId}/approve`, {
        method: "POST",
        body: { decision: "approved", note: "继续执行 live-smoke" },
      });
      if (approved.status !== 200 || !approved.data.ok) {
        throw new Error(`approve failed: ${approved.status} ${JSON.stringify(approved.data)}`);
      }
      if (approved.data.warning) throw new Error(`approve warning: ${approved.data.warning}`);
      const done = await waitDone(taskId, "approval task DONE");
      const step = done.state.steps[0];
      if (step.status !== "PASS") throw new Error(`approval step status=${step.status}`);
      if (step.attempt !== 1) throw new Error(`approval continuation changed attempt to ${step.attempt}`);
      const artifact = path.join(workspace, artifactRel);
      if (!fs.existsSync(artifact) || !fs.readFileSync(artifact, "utf8").includes("live-t3-approval-ok")) {
        throw new Error("approval artifact missing expected marker");
      }
      const events = fs.readFileSync(path.join(workspace, `.agent-flow/${taskId}/console-events.jsonl`), "utf8");
      if (!events.includes(`已向员工 ${employee} 发送审批通过后的恢复指令`)) {
        throw new Error("approval continuation event missing");
      }
      if (done.pending_resume) throw new Error("pending_resume was not cleared after finish");
      return {
        taskId,
        stepStatus: step.status,
        attempt: step.attempt,
        approvalDecision: done.state.approval.decision,
        artifact: artifactRel,
        eventContinuation: true,
      };
    });

    report.ok = report.cases.every((c) => c.status !== "FAIL");
  } catch (error) {
    report.ok = false;
    report.error = error.message;
    console.error("SMOKE_ABORTED", error.message);
  } finally {
    try {
      const health = await api("health");
      const running = health?.data?.running || [];
      for (const taskId of running) {
        await api(`tasks/${encodeURIComponent(taskId)}/stop`, { method: "POST" });
      }
      if (running.length) {
        await Promise.all(
          running.map((taskId) => app.runner.waitForIdle(taskId).catch(() => undefined)),
        );
      }
    } catch {
      // best effort
    }
    try {
      await app.close();
    } catch {
      // best effort
    }
    await sleep(1000);
    report.finishedAt = new Date().toISOString();
    if (opts.keep || KEEP) {
      report.workspaceKept = true;
      report.workspace = workspace;
    } else {
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (error) {
        report.workspaceKept = true;
        report.workspace = workspace;
        report.cleanupWarning = error.message;
      }
    }
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (opts.report) fs.writeFileSync(path.resolve(opts.report), text, "utf8");
    process.stdout.write(text);
  }
  return report.ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
