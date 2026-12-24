import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readDispatch, markDispatch, writeApprovalResume } from "../lib/dispatch-state.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../lib/engine.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { createTaskRunner } from "../lib/runner.mjs";
import {
  ensureRegistryInitialized,
  nowIso,
  readJson,
  saveRegistry,
  taskDirOf,
  taskStatePath,
} from "../lib/workspace.mjs";
import { removeDir } from "./helpers.mjs";

function writeRole(root) {
  fs.mkdirSync(path.join(root, ".agents", "roles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".agents", "roles", "analyst.md"), "# analyst\n", "utf8");
}

async function setupTask(engine, root, taskId, stepId, outputs = []) {
  const taskDir = taskDirOf(root, taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const plan = {
    employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
    steps: [
      {
        id: stepId,
        title: `步骤 ${stepId}`,
        employee: "analyst",
        depends_on: [],
        instructions: "测试",
        inputs: [],
        outputs,
        acceptance: ["ok"],
        max_retries: 0,
      },
    ],
  };
  const planPath = path.join(taskDir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");
  await engine.init(root, { taskDir, taskId, request: taskId, planPath, maxRetries: 0 });
  return taskDir;
}

function makeRunner(root, bridge) {
  const engine = createEngine();
  const runner = createTaskRunner({
    engine,
    getConfig: () => ({ workspaceRoot: root, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
    getBridge: () => bridge,
  });
  async function run(taskId) {
    runner.start(taskId);
    await runner.waitForIdle(taskId);
    return readJson(taskStatePath(root, taskId), "STATE.json");
  }
  return { engine, runner, run };
}

class StopAfterReplyBridge extends MockBridge {
  async wait(args) {
    const result = await super.wait(args);
    if (this.onFirstReply) {
      const hook = this.onFirstReply;
      this.onFirstReply = null;
      hook();
    }
    return result;
  }
}

test("resume blocks instead of accepting another task's reply from a reused employee thread", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-reassigned-"));
  try {
    writeRole(root);
    const engine = createEngine();
    const oneDir = await setupTask(engine, root, "one", "alpha");
    await setupTask(engine, root, "two", "beta");
    const bridge = new StopAfterReplyBridge({ delayMs: 2 });
    const { runner, run } = makeRunner(root, bridge);

    bridge.onFirstReply = () => runner.stop("one");
    const paused = await run("one");
    assert.equal(paused.status, "RUNNING");
    assert.equal(paused.steps[0].status, "RUNNING");

    const two = await run("two");
    assert.equal(two.status, "DONE");
    assert.match(two.steps[0].summary, /完成步骤 beta/);

    const resumed = await run("one");
    assert.equal(resumed.status, "BLOCKED");
    assert.equal(resumed.steps[0].status, "BLOCKED");
    assert.doesNotMatch(String(resumed.steps[0].summary || ""), /完成步骤 beta/);
    assert.match(String(resumed.last_error || ""), /无法确认|核对/);
    assert.equal(
      resumed.history.some((h) => h.step_id === "alpha" && h.result === "PASS"),
      false,
    );
    assert.match(
      fs.readFileSync(path.join(oneDir, "console-events.jsonl"), "utf8"),
      /恢复步骤 alpha 前核对失败/,
    );
    const memoryIndex = path.join(root, ".agents", "employees", "analyst", "task-index.md");
    if (fs.existsSync(memoryIndex)) {
      assert.doesNotMatch(fs.readFileSync(memoryIndex, "utf8"), /one \/ alpha/);
    }
  } finally {
    await removeDir(root);
  }
});

test("same-task stop and resume still completes from the original reply", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-resume-"));
  try {
    writeRole(root);
    const engine = createEngine();
    await setupTask(engine, root, "solo", "alpha");
    const bridge = new StopAfterReplyBridge({ delayMs: 2 });
    const { runner, run } = makeRunner(root, bridge);

    bridge.onFirstReply = () => runner.stop("solo");
    const paused = await run("solo");
    assert.equal(paused.status, "RUNNING");
    assert.equal(paused.steps[0].status, "RUNNING");

    const resumed = await run("solo");
    assert.equal(resumed.status, "DONE");
    assert.equal(resumed.steps[0].status, "PASS");
    assert.equal(resumed.steps[0].attempt, 1, "resume must not start a new attempt");
    assert.match(resumed.steps[0].summary, /完成步骤 alpha/);
    assert.equal(resumed.history[0].dispatch_id, paused.steps[0].dispatch_id);
  } finally {
    await removeDir(root);
  }
});

test("legacy RUNNING step without a dispatch record blocks for manual verification", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-legacy-"));
  try {
    writeRole(root);
    const engine = createEngine();
    const taskDir = await setupTask(engine, root, "legacy", "alpha");
    const registry = ensureRegistryInitialized(root);
    registry.employees.analyst = {
      role: "分析师",
      role_file: ".agents/roles/analyst.md",
      threadId: "mock:legacy",
      link: null,
      status: "active",
      created_at: nowIso(),
      last_used_at: nowIso(),
      last_task_id: "legacy",
    };
    saveRegistry(root, registry);
    await engine.start(root, taskDir, "alpha", "dispatch-legacy");
    const stateBefore = readJson(taskStatePath(root, "legacy"), "STATE.json");
    assert.equal(stateBefore.steps[0].status, "RUNNING");
    const bridge = new MockBridge({ delayMs: 2 });
    const { run } = makeRunner(root, bridge);
    const result = await run("legacy");
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.steps[0].status, "BLOCKED");
    assert.match(String(result.last_error || ""), /找不到对应的派发记录/);
    assert.equal(result.history.some((h) => h.result === "PASS"), false);
    assert.equal(result.history.at(-1).result, "BLOCKED");
  } finally {
    await removeDir(root);
  }
});

for (const phase of ["launch", "wait"]) {
  test(`process exit during ${phase} never duplicates dispatch on restart`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-crash-"));
    t.after(() => removeDir(root));
    writeRole(root);
    const dir = await setupTask(createEngine(), root, "crash", "alpha");
    const child = spawnSync(process.execPath, [
      fileURLToPath(new URL("./fixtures/crash-runner.mjs", import.meta.url)), root, phase,
    ], { timeout: 30000, encoding: "utf8" });
    assert.equal(child.status, 42, child.error?.message || child.stderr);
    const record = readDispatch(dir, "alpha");
    assert.equal(record.status, phase === "launch" ? "sending" : "sent");
    const bridge = new MockBridge({ delayMs: 1 });
    bridge.threads = new Map(readJson(path.join(root, "threads.json")));
    let sends = 0;
    bridge.launch = bridge.send = async () => { sends++; throw new Error("duplicate delivery"); };
    const state = await makeRunner(root, bridge).run("crash");
    assert.equal(sends, 0);
    assert.equal(state.steps[0].attempt, 1);
    assert.equal(state.status, phase === "launch" ? "BLOCKED" : "DONE", state.last_error);
    if (phase === "launch") assert.match(state.last_error, /sending/);
    else assert.equal(state.history[0].dispatch_id, record.dispatch_id);
  });
}

for (const source of ["dispatch", "approval"]) {
  test(`stale ${source} identity blocks before contacting a reused thread`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-stale-"));
    t.after(() => removeDir(root));
    writeRole(root);
    const dir = await setupTask(createEngine(), root, "solo", "alpha");
    const bridge = new StopAfterReplyBridge({ delayMs: 1 });
    const { runner, run } = makeRunner(root, bridge);
    bridge.onFirstReply = () => runner.stop("solo");
    const paused = await run("solo");
    assert.equal(paused.steps[0].status, "RUNNING");
    if (source === "dispatch") markDispatch(dir, "alpha", { dispatch_id: "old" });
    else writeApprovalResume(dir, { ...readDispatch(dir, "alpha"), status: "pending", dispatch_id: "old" });
    let contacts = 0;
    bridge.wait = bridge.read = bridge.send = async () => { contacts++; throw new Error("unexpected contact"); };
    const result = await run("solo");
    assert.equal(result.status, "BLOCKED");
    assert.equal(contacts, 0);
    assert.match(result.last_error, /不匹配/);
  });
}
