import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createEngine } from "../lib/engine.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { createTaskRunner } from "../lib/runner.mjs";
import { isParentInactiveError } from "../lib/t3-bridge.mjs";
import { taskDirOf, taskStatePath } from "../lib/workspace.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PARENT_ERROR =
  'T3 Code 工具 t3_thread_launch 返回错误: {"_tag":"OrchestratorMcpFailure","code":"parent_not_active","message":"The calling provider no longer owns an active thread run."}';

async function setupTask(root, taskId = "parent-task") {
  fs.mkdirSync(path.join(root, ".agents", "roles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".agents", "roles", "analyst.md"), "# analyst\n", "utf8");
  const taskDir = taskDirOf(root, taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const plan = {
    employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
    steps: [
      {
        id: "s1",
        title: "父线程恢复测试步骤",
        employee: "analyst",
        depends_on: [],
        instructions: "测试",
        inputs: [],
        outputs: [`.agent-flow/${taskId}/out/s1.md`],
        acceptance: ["s1 done"],
        max_retries: 1,
      },
    ],
  };
  const planPath = path.join(taskDir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");
  const engine = createEngine();
  await engine.init(root, { taskDir, taskId, request: "parent recovery", planPath, maxRetries: 1 });
  return { taskDir, engine };
}

test("isParentInactiveError recognizes T3 parent_not_active payloads", () => {
  assert.equal(isParentInactiveError(new Error(PARENT_ERROR)), true);
  assert.equal(isParentInactiveError(new Error("parent_not_active")), true);
  assert.equal(isParentInactiveError(new Error("some other error")), false);
});

test("runner auto-pauses and retries launch after parent_not_active without BLOCKED", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parent-dispatch-"));
  try {
    const taskId = "parent-dispatch";
    const { engine, taskDir } = await setupTask(tmp, taskId);
    let launches = 0;
    class FlakyLaunchBridge extends MockBridge {
      async launch(args) {
        launches += 1;
        if (launches === 1) throw new Error(PARENT_ERROR);
        return super.launch(args);
      }
    }
    const bridge = new FlakyLaunchBridge({ delayMs: 5 });
    const runner = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: tmp, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
      getBridge: () => bridge,
    });
    runner.start(taskId);
    await runner.waitForIdle(taskId);

    const state = JSON.parse(fs.readFileSync(taskStatePath(tmp, taskId), "utf8"));
    assert.equal(state.status, "DONE", JSON.stringify({ status: state.status, last_error: state.last_error }));
    assert.equal(state.steps[0].status, "PASS");
    assert.ok(state.steps[0].attempt >= 2, "step should be re-started after parent recovery");
    assert.equal(fs.existsSync(path.join(taskDir, "parent-wait.json")), false);
    assert.ok(fs.existsSync(path.join(tmp, `.agent-flow/${taskId}/out/s1.md`)));
    const events = fs.readFileSync(path.join(taskDir, "console-events.jsonl"), "utf8");
    assert.match(events, /parent_not_active/);
    assert.match(events, /父线程上下文已恢复/);
    const detailEvents = fs.readFileSync(path.join(taskDir, "console-events.jsonl"), "utf8");
    assert.doesNotMatch(detailEvents, /任务已置为 BLOCKED/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runner retries wait on parent_not_active and extends wait deadline", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parent-wait-"));
  try {
    const taskId = "parent-wait";
    const { engine, taskDir } = await setupTask(tmp, taskId);
    let waitCalls = 0;
    class FlakyWaitBridge extends MockBridge {
      async wait(args) {
        waitCalls += 1;
        if (waitCalls === 1) {
          // Even detecting an inactive parent can take longer than the step budget.
          await new Promise((resolve) => setTimeout(resolve, 160));
          throw new Error(PARENT_ERROR);
        }
        return super.wait(args);
      }
    }
    const bridge = new FlakyWaitBridge({ delayMs: 5 });
    const runner = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: tmp, mode: "mock", waitTimeoutMs: 100, parentRetryMs: 150 }),
      getBridge: () => bridge,
    });
    runner.start(taskId);
    await runner.waitForIdle(taskId);

    const state = JSON.parse(fs.readFileSync(taskStatePath(tmp, taskId), "utf8"));
    assert.equal(state.status, "DONE", JSON.stringify({ status: state.status, last_error: state.last_error }));
    assert.ok(waitCalls >= 2);
    assert.equal(fs.existsSync(path.join(taskDir, "parent-wait.json")), false);
    const events = fs.readFileSync(path.join(taskDir, "console-events.jsonl"), "utf8");
    assert.match(events, /保持 RUNNING 并等待父线程恢复/);
    assert.match(events, /父线程上下文已恢复/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runner retries read on parent_not_active and finishes normally", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "parent-read-"));
  try {
    const taskId = "parent-read";
    const { engine, taskDir } = await setupTask(tmp, taskId);
    let readCalls = 0;
    class FlakyReadBridge extends MockBridge {
      async read(args) {
        readCalls += 1;
        if (readCalls === 1) throw new Error(PARENT_ERROR);
        return super.read(args);
      }
    }
    const bridge = new FlakyReadBridge({ delayMs: 5 });
    const runner = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: tmp, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 40 }),
      getBridge: () => bridge,
    });
    runner.start(taskId);
    await runner.waitForIdle(taskId);

    const state = JSON.parse(fs.readFileSync(taskStatePath(tmp, taskId), "utf8"));
    assert.equal(state.status, "DONE", JSON.stringify({ status: state.status, last_error: state.last_error }));
    assert.ok(readCalls >= 2);
    assert.equal(fs.existsSync(path.join(taskDir, "parent-wait.json")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("host-watch prints help without requiring a server", () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, "scripts", "host-watch.mjs"), "--help"], {
    encoding: "utf8",
  });
  assert.match(out, /--task/);
  assert.match(out, /parent_not_active/);
  assert.match(out, /--all-running/);
});
