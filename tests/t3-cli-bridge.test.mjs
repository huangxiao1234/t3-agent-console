import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCli } from "../lib/t3-cli.mjs";
import { T3CliBridge, pickAssistantMessageForRun } from "../lib/t3-cli-bridge.mjs";
import { createConfigStore } from "../lib/config.mjs";
import { createConsoleServer } from "../server.mjs";
import { readDispatch, readApprovalResume } from "../lib/dispatch-state.mjs";
import { removeDir } from "./helpers.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 20000, interval = 30, label = "condition" } = {}) {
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

test("createCli strips parent MCP env vars and respects baseDir and stdin", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-cli-env-"));
  const fakeBin = path.join(tmp, process.platform === "win32" ? "fake-t3.cmd" : "fake-t3.sh");
  const fakeScript = path.join(tmp, "fake-cli.mjs");
  try {
    fs.writeFileSync(
      fakeScript,
      `import fs from "node:fs";
const stdin = fs.readFileSync(0, "utf8");
const leaked = Object.keys(process.env).filter((k) => /^T3(?:_ACP|CODE)?_MCP_/i.test(k));
process.stdout.write(JSON.stringify({
  args: process.argv.slice(2),
  stdin,
  leaked,
  t3Home: process.env.T3CODE_HOME || "",
}));
`,
      "utf8",
    );
    const cli = createCli(
      {
        ...process.env,
        AGENT_CONSOLE_T3_BIN: process.execPath,
        T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9999/mcp",
        T3_ACP_MCP_AUTHORIZATION: "Bearer secret",
        T3CODE_MCP_TOKEN: "secret-2",
        T3_MCP_ENDPOINT: "http://127.0.0.1:8888/mcp",
      },
      { baseDir: path.join(tmp, "custom-home") },
    );
    const res = await cli([fakeScript, "thread", "send", "t1", "-"], "hello world");
    assert.deepEqual(res.leaked, []);
    assert.equal(res.t3Home, path.join(tmp, "custom-home"));
    assert.equal(res.stdin, "hello world");
    assert.deepEqual(res.args.slice(-2), ["-", "--json"]);
  } finally {
    await removeDir(tmp);
  }
});

test("pickAssistantMessageForRun strictly filters by runId", () => {
  const shown = {
    messages: [
      { role: "user", runId: "run-1", text: "boss task" },
      { role: "assistant", runId: "run-1", text: "STATUS: PASS\nARTIFACT: a.md\nSUMMARY: from run 1\nNEXT_ACTION: next" },
      { role: "user", runId: "run-2", text: "user direct chat" },
      { role: "assistant", runId: "run-2", text: "STATUS: FAIL\nARTIFACT: NONE\nSUMMARY: from direct chat\nNEXT_ACTION: stop" },
    ],
  };
  assert.match(pickAssistantMessageForRun(shown, { runId: "run-1" }), /from run 1/);
  assert.equal(pickAssistantMessageForRun(shown, { runId: "run-3" }), "");
  assert.match(pickAssistantMessageForRun(shown), /from direct chat/);
});

test("T3CliBridge cli transport handles queued run, ignores user chat, and reports failure", async () => {
  const calls = [];
  let showCount = 0;
  const cliImpl = async (args, input) => {
    calls.push({ args, input });
    if (args[0] === "thread" && args[1] === "list") return [{ threadId: "t-existing", projectId: "proj-1" }];
    if (args[0] === "thread" && args[1] === "start") {
      return { threadId: "t-new", projectId: "proj-1", runId: "run-1" };
    }
    if (args[0] === "thread" && args[1] === "send") {
      return { threadId: args[2], runId: "run-2", status: "queued", delivery: "queued" };
    }
    if (args[0] === "thread" && args[1] === "show") {
      showCount += 1;
      if (args[2] === "t-new") {
        return {
          thread: { threadId: "t-new", link: "https://app.t3.codes/threads/e/t-new", status: "running" },
          messages: [],
        };
      }
      if (args[2] === "t-fail") {
        return {
          thread: {
            threadId: "t-fail",
            status: "failed",
            activeRunId: null,
            latestRunId: "run-1",
          },
          messages: [{ role: "user", runId: "run-1", text: "hi" }],
          error: "usage limit reached",
        };
      }
      if (showCount <= 2) {
        // User's direct run-1 is still active while our run-2 is queued
        return {
          thread: {
            threadId: "t-reuse",
            status: "running",
            activeRunId: "run-1",
            latestRunId: "run-2",
          },
          messages: [
            { role: "assistant", runId: "run-1", text: "STATUS: FAIL\nARTIFACT: NONE\nSUMMARY: user chat\nNEXT_ACTION: none" },
          ],
        };
      }
      // run-2 completed AND user already started run-3 afterward
      return {
        thread: {
          threadId: "t-reuse",
          status: "running",
          activeRunId: "run-3",
          latestRunId: "run-3",
        },
        messages: [
          { role: "assistant", runId: "run-1", text: "STATUS: FAIL\nARTIFACT: NONE\nSUMMARY: user chat\nNEXT_ACTION: none" },
          { role: "assistant", runId: "run-2", text: "STATUS: PASS\nARTIFACT: out.md\nSUMMARY: run 2 done\nNEXT_ACTION: ok" },
          { role: "assistant", runId: "run-3", text: "STATUS: FAIL\nARTIFACT: NONE\nSUMMARY: later chat\nNEXT_ACTION: none" },
        ],
      };
    }
    throw new Error(`unexpected cli call: ${args.join(" ")}`);
  };

  const bridge = new T3CliBridge({
    transport: "cli",
    projectId: "proj-1",
    provider: "codex",
    model: "gpt-test",
    pollMs: 20,
    cliImpl,
  });

  const info = await bridge.testConnection();
  assert.equal(info.ok, true);
  assert.equal(info.transport, "cli");
  assert.equal(info.threadCount, 1);

  const launched = await bridge.launch({ title: "员工-A", message: "hello" });
  assert.equal(launched.threadId, "t-new");
  assert.equal(launched.runId, "run-1");
  assert.equal(launched.link, "https://app.t3.codes/threads/e/t-new");

  const sent = await bridge.send({ threadId: "t-reuse", message: "step task" });
  assert.equal(sent.runId, "run-2");
  assert.equal(sent.delivery, "queued");

  const waited = await bridge.wait({ threadId: "t-reuse", runId: "run-2", timeoutMs: 2000 });
  assert.equal(waited.timedOut, false);
  assert.equal(waited.status, "completed");

  const read = await bridge.read({ threadId: "t-reuse", runId: "run-2" });
  assert.equal(read.protocol.ok, true);
  assert.equal(read.protocol.status, "PASS");
  assert.equal(read.protocol.summary, "run 2 done");

  const failedWait = await bridge.wait({ threadId: "t-fail", runId: "run-2", timeoutMs: 500 });
  assert.equal(failedWait.timedOut, false);
  assert.equal(failedWait.status, "failed");
  assert.match(failedWait.error, /usage limit/);

  const interrupted = await bridge.interrupt({ threadId: "t-reuse" });
  assert.equal(interrupted.interrupted, false);
  assert.equal(interrupted.unsupported, true);
});

test("T3CliBridge workflow transport waits through waiting status and uses dispatchId key", async () => {
  const calls = [];
  let wfShows = 0;
  const cliImpl = async (args) => {
    calls.push(args);
    if (args[0] === "workflow" && args[1] === "list") return [];
    if (args[0] === "thread" && args[1] === "list") return [];
    if (args[0] === "workflow" && args[1] === "start") {
      return { run: { runId: "wf-1", status: "running" }, steps: [] };
    }
    if (args[0] === "workflow" && args[1] === "show") {
      wfShows += 1;
      if (wfShows === 1) {
        return {
          run: { runId: "wf-1", status: "waiting", detail: "agent employee", result: null },
          steps: [{ name: "employee", threadId: "workflow:emp-1", status: "running" }],
        };
      }
      return {
        run: {
          runId: "wf-1",
          status: "completed",
          detail: null,
          result: {
            text: "STATUS: PASS\nARTIFACT: out.md\nSUMMARY: workflow complete\nNEXT_ACTION: done",
            threadId: "workflow:emp-1",
          },
        },
        steps: [{ name: "employee", threadId: "workflow:emp-1", status: "completed" }],
      };
    }
    if (args[0] === "thread" && args[1] === "show") {
      return { thread: { threadId: "workflow:emp-1", link: "https://app.t3.codes/threads/e/wf" } };
    }
    if (args[0] === "workflow" && args[1] === "cancel") {
      return { run: { runId: "wf-1", status: "cancelled" } };
    }
    throw new Error(`unexpected cli call: ${args.join(" ")}`);
  };

  const bridge = new T3CliBridge({
    transport: "workflow",
    projectId: "proj-1",
    pollMs: 20,
    cliImpl,
  });

  const info = await bridge.testConnection();
  assert.equal(info.transport, "workflow");

  const launched = await bridge.launch({
    title: "员工-WF",
    message: "do work",
    dispatchId: "dispatch-key-1",
  });
  assert.equal(launched.threadId, "workflow:emp-1");
  assert.equal(launched.workflowRunId, "wf-1");
  assert.equal(launched.link, "https://app.t3.codes/threads/e/wf");

  const startCall = calls.find((c) => c[0] === "workflow" && c[1] === "start");
  assert.equal(startCall[4], "dispatch-key-1");

  const waited = await bridge.wait({ threadId: launched.threadId, workflowRunId: "wf-1", timeoutMs: 2000 });
  assert.equal(waited.status, "completed");
  assert.equal(waited.timedOut, false);

  const read = await bridge.read({ threadId: launched.threadId, workflowRunId: "wf-1" });
  assert.equal(read.protocol.ok, true);
  assert.equal(read.protocol.summary, "workflow complete");

  const cancelled = await bridge.interrupt({ workflowRunId: "wf-1" });
  assert.equal(cancelled.interrupted, true);
});

test("config store defaults to cli transport and supports workflow without requiring MCP token", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-cli-cfg-"));
  try {
    const defaultStore = createConfigStore({
      dataDir: path.join(tmp, "data-default"),
      env: {
        AGENT_FLOW_WORKSPACE: path.join(tmp, "ws"),
        AGENT_CONSOLE_MODE: "t3",
      },
    });
    const defaultCfg = defaultStore.load();
    assert.equal(defaultCfg.t3Transport, "cli");
    assert.equal(defaultStore.effectiveConnection(defaultCfg).source, "cli:cli");
    assert.equal(defaultStore.effectiveConnection(defaultCfg).configured, true);

    const store = createConfigStore({
      dataDir: path.join(tmp, "data"),
      env: {
        AGENT_FLOW_WORKSPACE: path.join(tmp, "ws"),
        AGENT_CONSOLE_MODE: "t3",
        AGENT_CONSOLE_T3_TRANSPORT: "workflow",
        AGENT_CONSOLE_BOSS_THREAD_ID: "boss-1",
      },
    });
    const cfg = store.load();
    assert.equal(cfg.t3Transport, "workflow");
    assert.equal(cfg.bossThreadId, "boss-1");
    const conn = store.effectiveConnection(cfg);
    assert.equal(conn.configured, true);
    assert.equal(conn.source, "cli:workflow");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("server runs cli transport end-to-end, tracks run_id and approval workflowRunId, and notifies boss once", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-cli-e2e-"));
  const workspace = path.join(tmp, "workspace");
  const notifications = [];
  let launchCounter = 0;
  let sendCounter = 0;
  const fakeCliBridge = {
    mode: "t3",
    transport: "workflow",
    isMock: false,
    supportsRunId: true,
    supportsFreshContext: false,
    async testConnection() {
      return { ok: true, mode: "t3", transport: "workflow", projectId: "proj-1" };
    },
    async launch({ title, dispatchId }) {
      launchCounter += 1;
      return {
        threadId: `workflow:emp-${launchCounter}`,
        workflowRunId: `wf-launch-${dispatchId}`,
        runId: `run-launch-${launchCounter}`,
        link: `https://app.t3.codes/threads/e/emp-${launchCounter}`,
      };
    },
    async send({ threadId, dispatchId }) {
      sendCounter += 1;
      return {
        threadId,
        workflowRunId: `wf-send-${dispatchId}`,
        runId: `run-send-${sendCounter}`,
        delivery: "workflow",
      };
    },
    async notifyThread({ threadId, message }) {
      notifications.push({ threadId, message });
      return { threadId, runId: `notify-${notifications.length}` };
    },
    async wait({ threadId, workflowRunId }) {
      return { threadId, workflowRunId, status: "completed", timedOut: false };
    },
    async read({ workflowRunId }) {
      if (String(workflowRunId).startsWith("wf-launch-")) {
        return {
          raw: {},
          items: [],
          lastAssistantText: "STATUS: BLOCKED\nARTIFACT: NONE\nSUMMARY: 等待审批\nNEXT_ACTION: approve",
          protocol: {
            ok: true,
            status: "BLOCKED",
            artifact: "NONE",
            summary: "等待审批",
            nextAction: "approve",
          },
        };
      }
      const outPath = path.join(workspace, ".agent-flow", "cli-e2e", "handoffs", "step1.md");
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, "ok\n", "utf8");
      return {
        raw: {},
        items: [],
        lastAssistantText:
          "STATUS: PASS\nARTIFACT: .agent-flow/cli-e2e/handoffs/step1.md\nSUMMARY: 审批后完成\nNEXT_ACTION: done",
        protocol: {
          ok: true,
          status: "PASS",
          artifact: ".agent-flow/cli-e2e/handoffs/step1.md",
          summary: "审批后完成",
          nextAction: "done",
        },
      };
    },
  };

  const app = createConsoleServer({
    dataDir: path.join(tmp, "data"),
    t3BridgeFactory: () => fakeCliBridge,
    env: {
      ...process.env,
      T3_ACP_MCP_ENDPOINT: "",
      T3_ACP_MCP_AUTHORIZATION: "",
      T3_MCP_TOKEN: "",
      AGENT_FLOW_WORKSPACE: workspace,
      AGENT_CONSOLE_MODE: "t3",
      AGENT_CONSOLE_T3_TRANSPORT: "workflow",
      AGENT_CONSOLE_BOSS_THREAD_ID: "boss-thread-1",
    },
  });
  const { port } = await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  try {
    await fetch(`${base}/api/workspace/bootstrap`, { method: "POST", body: "{}" });
    const created = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "cli-e2e",
        request: "CLI Workflow 联调",
        autoRun: true,
        plan: {
          employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
          steps: [
            {
              id: "s1",
              title: "步骤一",
              employee: "analyst",
              depends_on: [],
              outputs: [".agent-flow/<task_id>/handoffs/step1.md"],
              acceptance: ["exists"],
              max_retries: 0,
            },
          ],
        },
      }),
    });
    assert.equal(created.status, 201);

    await waitFor(
      async () => {
        const res = await (await fetch(`${base}/api/tasks/cli-e2e`)).json();
        return res.task.status === "WAITING_APPROVAL" && !res.running ? res : null;
      },
      { label: "WAITING_APPROVAL" },
    );
    const taskDir = path.join(workspace, ".agent-flow", "cli-e2e");
    const dispatchBefore = readDispatch(taskDir, "s1");
    assert.equal(dispatchBefore.transport, "workflow");
    assert.equal(dispatchBefore.run_id, "run-launch-1");
    assert.match(dispatchBefore.workflow_run_id, /^wf-launch-/);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].message, /WAITING_APPROVAL/);

    const approved = await fetch(`${base}/api/tasks/cli-e2e/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approved", note: "ok" }),
    });
    assert.equal(approved.status, 200);

    await waitFor(
      async () => {
        const res = await (await fetch(`${base}/api/tasks/cli-e2e`)).json();
        return res.task.status === "DONE" && !res.running ? res : null;
      },
      { label: "DONE" },
    );
    const approvalAfter = readApprovalResume(taskDir);
    assert.equal(approvalAfter, null, "approval resume sidecar cleared after completion");
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1].threadId, "boss-thread-1");
    assert.match(notifications[1].message, /DONE/);
    assert.match(notifications[1].message, /step1\.md/);

    // Re-running an already DONE task must not spam boss notification
    await fetch(`${base}/api/tasks/cli-e2e/run`, { method: "POST" });
    await sleep(300);
    assert.equal(notifications.length, 2);
  } finally {
    await app.close();
    await removeDir(tmp);
  }
});

// Golden JSON schema contract tests captured verbatim from official `t3 v0.1.17`.
// If T3 Code changes any CLI JSON field name or nesting, update both the fixtures
// and `lib/t3-cli-bridge.mjs` deliberately.
test("golden contract (t3 v0.1.17): thread start/send/show/list JSON shapes", async () => {
  const threadId = "mcp:1d84f9df-be29-4bac-9451-f2a6fef1a7ff";
  const projectId = "e91fa27f-98f0-4275-94e8-7e63de7d26e7";
  const run1 = "run:thread:mcp%3A1d84f9df-be29-4bac-9451-f2a6fef1a7ff:ordinal:1";
  const run2 = "run:thread:mcp%3A1d84f9df-be29-4bac-9451-f2a6fef1a7ff:ordinal:2";
  const link = `https://app.t3.codes/threads/${projectId}/${threadId}`;
  let showCalls = 0;

  const cliImpl = async (args) => {
    if (args[0] === "thread" && args[1] === "list") {
      // Top-level JSON array (not wrapped in { threads: [...] }).
      return [
        {
          threadId,
          projectId,
          title: "Probe CLI",
          link,
          status: "running",
          parentThreadId: null,
        },
      ];
    }
    if (args[0] === "thread" && args[1] === "start") {
      // Real `thread start` does NOT include `link`.
      return { threadId, projectId, runId: run1 };
    }
    if (args[0] === "thread" && args[1] === "send") {
      return {
        threadId,
        link,
        messageId: "message:mcp:1d84f9df-be29-4bac-9451-f2a6fef1a7ff:2",
        runId: run2,
        status: "queued",
        delivery: "queued",
      };
    }
    if (args[0] === "thread" && args[1] === "show") {
      showCalls += 1;
      if (args[2] === "mcp:failed-thread") {
        return {
          thread: {
            threadId: "mcp:failed-thread",
            projectId,
            title: "Probe Failed",
            link,
            status: "failed",
            latestRunId: run1,
            activeRunId: null,
            parentThreadId: null,
            runCount: 1,
          },
          messages: [{ role: "user", runId: run1, text: "do task" }],
          error: "You\u2019ve hit your usage limit. Try again later.",
        };
      }
      if (showCalls <= 2) {
        // Call 1: launch metadata lookup for `link`. Call 2: wait poll while run1 is active and run2 is queued.
        return {
          thread: {
            threadId,
            projectId,
            title: "Probe CLI",
            link,
            status: "running",
            latestRunId: run2,
            activeRunId: run1,
            parentThreadId: null,
            runCount: 2,
          },
          messages: [{ role: "user", runId: run1, text: "first turn" }],
          error: null,
        };
      }
      return {
        thread: {
          threadId,
          projectId,
          title: "Probe CLI",
          link,
          status: "completed",
          latestRunId: run2,
          activeRunId: null,
          parentThreadId: null,
          runCount: 2,
        },
        messages: [
          { role: "user", runId: run1, text: "first turn" },
          { role: "assistant", runId: run1, text: "direct chat noise" },
          { role: "user", runId: run2, text: "second turn" },
          {
            role: "assistant",
            runId: run2,
            text: "STATUS: PASS\nARTIFACT: out.md\nSUMMARY: golden ok\nNEXT_ACTION: done",
          },
        ],
        error: null,
      };
    }
    throw new Error(`unexpected cli call: ${args.join(" ")}`);
  };

  const bridge = new T3CliBridge({
    transport: "cli",
    projectId,
    pollMs: 20,
    cliImpl,
  });

  const conn = await bridge.testConnection();
  assert.equal(conn.ok, true);
  assert.equal(conn.threadCount, 1);

  const launched = await bridge.launch({ title: "Probe CLI", message: "first turn" });
  assert.equal(launched.threadId, threadId);
  assert.equal(launched.projectId, projectId);
  assert.equal(launched.runId, run1);
  assert.equal(launched.link, link);

  const sent = await bridge.send({ threadId, message: "second turn" });
  assert.equal(sent.runId, run2);
  assert.equal(sent.messageId, "message:mcp:1d84f9df-be29-4bac-9451-f2a6fef1a7ff:2");
  assert.equal(sent.status, "queued");
  assert.equal(sent.delivery, "queued");

  const waited = await bridge.wait({ threadId, runId: run2, timeoutMs: 1000 });
  assert.equal(waited.timedOut, false);
  assert.equal(waited.status, "completed");

  const read = await bridge.read({ threadId, runId: run2 });
  assert.equal(read.protocol.ok, true);
  assert.equal(read.protocol.status, "PASS");
  assert.equal(read.protocol.summary, "golden ok");

  const failedWait = await bridge.wait({
    threadId: "mcp:failed-thread",
    runId: run2,
    timeoutMs: 500,
  });
  assert.equal(failedWait.timedOut, false);
  assert.equal(failedWait.status, "failed");
  assert.match(failedWait.error, /usage limit/);

  const failedRead = await bridge.read({ threadId: "mcp:failed-thread", runId: run2 });
  assert.equal(failedRead.lastAssistantText, "");
  assert.match(failedRead.error, /usage limit/);
});

test("golden contract (t3 v0.1.17): workflow start/show/cancel JSON shapes", async () => {
  const wfRunId = "5582e47217ad98c573b5cb52d1190412";
  const wfThreadId = "workflow:emp-5582e47217ad98c5";
  const wfLink = `https://app.t3.codes/threads/proj-1/${wfThreadId}`;
  let wfShowCalls = 0;

  const cliImpl = async (args) => {
    if (args[0] === "workflow" && args[1] === "start") {
      return {
        run: {
          runId: wfRunId,
          workflow: "agent-console-step",
          version: 1,
          title: "员工-Golden",
          status: "running",
          detail: null,
          result: null,
          pauses: 0,
          retired: false,
          resumesAt: null,
          parentRunId: null,
          parentStep: null,
          startedAt: "2026-12-25T10:00:00.000Z",
          updatedAt: "2026-12-25T10:00:00.000Z",
          endedAt: null,
        },
        steps: [],
      };
    }
    if (args[0] === "workflow" && args[1] === "show") {
      wfShowCalls += 1;
      if (wfShowCalls <= 2) {
        return {
          run: {
            runId: wfRunId,
            workflow: "agent-console-step",
            version: 1,
            title: "员工-Golden",
            status: "waiting",
            detail: "agent employee",
            result: null,
            pauses: 0,
            retired: false,
            resumesAt: null,
            parentRunId: null,
            parentStep: null,
            startedAt: "2026-12-25T10:00:00.000Z",
            updatedAt: "2026-12-25T10:00:01.000Z",
            endedAt: null,
          },
          steps: [
            {
              name: "employee",
              kind: "agent",
              status: "running",
              attempts: 2,
              detail: null,
              threadId: wfThreadId,
              result: null,
              startedAt: "2026-12-25T10:00:00.500Z",
              endedAt: null,
            },
          ],
        };
      }
      return {
        run: {
          runId: wfRunId,
          workflow: "agent-console-step",
          version: 1,
          title: "员工-Golden",
          status: "completed",
          detail: null,
          result: {
            threadId: wfThreadId,
            text: "STATUS: PASS\nARTIFACT: wf.md\nSUMMARY: golden workflow ok\nNEXT_ACTION: done",
          },
          pauses: 0,
          retired: false,
          resumesAt: null,
          parentRunId: null,
          parentStep: null,
          startedAt: "2026-12-25T10:00:00.000Z",
          updatedAt: "2026-12-25T10:00:05.000Z",
          endedAt: "2026-12-25T10:00:05.000Z",
        },
        steps: [
          {
            name: "employee",
            kind: "agent",
            status: "completed",
            attempts: 2,
            detail: null,
            threadId: wfThreadId,
            result: { threadId: wfThreadId },
            startedAt: "2026-12-25T10:00:00.500Z",
            endedAt: "2026-12-25T10:00:05.000Z",
          },
        ],
      };
    }
    if (args[0] === "thread" && args[1] === "show") {
      return {
        thread: {
          threadId: wfThreadId,
          projectId: "proj-1",
          link: wfLink,
          parentThreadId: null,
        },
        messages: [{ role: "system", text: "workflow context" }],
        error: null,
      };
    }
    if (args[0] === "workflow" && args[1] === "cancel") {
      return {
        run: {
          runId: wfRunId,
          workflow: "agent-console-step",
          version: 1,
          title: "员工-Golden",
          status: "cancelled",
          detail: "probe complete",
          result: null,
          pauses: 0,
          retired: false,
          resumesAt: null,
          parentRunId: null,
          parentStep: null,
          startedAt: "2026-12-25T10:00:00.000Z",
          updatedAt: "2026-12-25T10:00:06.000Z",
          endedAt: "2026-12-25T10:00:06.000Z",
        },
        steps: [
          {
            name: "employee",
            kind: "agent",
            status: "failed",
            attempts: 2,
            detail: "cancelled",
            threadId: wfThreadId,
            result: null,
            startedAt: "2026-12-25T10:00:00.500Z",
            endedAt: "2026-12-25T10:00:06.000Z",
          },
        ],
      };
    }
    throw new Error(`unexpected cli call: ${args.join(" ")}`);
  };

  const bridge = new T3CliBridge({
    transport: "workflow",
    projectId: "proj-1",
    pollMs: 20,
    cliImpl,
  });

  const launched = await bridge.launch({
    title: "员工-Golden",
    message: "run golden",
    dispatchId: "dispatch-golden-1",
  });
  assert.equal(launched.workflowRunId, wfRunId);
  assert.equal(launched.threadId, wfThreadId);
  assert.equal(launched.link, wfLink);

  const waited = await bridge.wait({
    threadId: wfThreadId,
    workflowRunId: wfRunId,
    timeoutMs: 1000,
  });
  assert.equal(waited.timedOut, false);
  assert.equal(waited.status, "completed");

  const read = await bridge.read({ threadId: wfThreadId, workflowRunId: wfRunId });
  assert.equal(read.protocol.ok, true);
  assert.equal(read.protocol.summary, "golden workflow ok");
  assert.equal(read.error, null);

  const cancelled = await bridge.interrupt({ threadId: wfThreadId, workflowRunId: wfRunId });
  assert.equal(cancelled.interrupted, true);
  assert.equal(cancelled.raw.run.status, "cancelled");
  assert.equal(cancelled.raw.steps[0].status, "failed");
});
