import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../lib/engine.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { createTaskRunner } from "../lib/runner.mjs";
import { lockPathForRunLease, tryAcquireRunLease, activeRunOwner } from "../lib/fs-lock.mjs";
import { taskDirOf, taskStatePath } from "../lib/workspace.mjs";

function setupPlan(root, taskId) {
  fs.mkdirSync(path.join(root, ".agents", "roles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".agents", "roles", "analyst.md"), "# analyst\n", "utf8");
  const taskDir = taskDirOf(root, taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const plan = {
    employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
    steps: [
      {
        id: "s1",
        title: "lease step",
        employee: "analyst",
        depends_on: [],
        instructions: "测试",
        inputs: [],
        outputs: [`.agent-flow/${taskId}/out/s1.md`],
        acceptance: ["ok"],
        max_retries: 1,
      },
    ],
  };
  const planPath = path.join(taskDir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");
  const engine = createEngine();
  return engine.init(root, { taskDir, taskId, request: "lease test", planPath, maxRetries: 1 }).then(() => ({ engine, taskDir }));
}

test("cross-process run lease prevents duplicate runners and releases after finish", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "run-lease-"));
  try {
    const taskId = "lease-task";
    const { engine } = await setupPlan(tmp, taskId);
    const bridgeA = new MockBridge({ delayMs: 250 });
    const runnerA = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: tmp, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
      getBridge: () => bridgeA,
    });
    const runnerB = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: tmp, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
      getBridge: () => new MockBridge({ delayMs: 1 }),
    });
    const first = runnerA.start(taskId);
    assert.equal(first.started, true);
    const second = runnerB.start(taskId);
    assert.equal(second.started, false);
    assert.equal(second.alreadyRunning, true);
    assert.equal(second.owner?.pid, process.pid);
    const leasePath = lockPathForRunLease(tmp, taskId);
    assert.ok(fs.existsSync(leasePath));

    await runnerA.waitForIdle(taskId);
    const state = JSON.parse(fs.readFileSync(taskStatePath(tmp, taskId), "utf8"));
    assert.equal(state.status, "DONE");
    assert.equal(state.steps[0].attempt, 1, "second runner must not duplicate dispatch");
    assert.equal(fs.existsSync(leasePath), false, "lease must be released after job finishes");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stale run lease from dead pid is reclaimed", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "run-lease-stale-"));
  try {
    const taskId = "lease-stale";
    const { engine } = await setupPlan(tmp, taskId);
    const leasePath = lockPathForRunLease(tmp, taskId);
    fs.mkdirSync(leasePath, { recursive: true });
    fs.writeFileSync(
      path.join(leasePath, "owner.json"),
      JSON.stringify({ pid: 9999999, host: os.hostname(), createdAt: new Date().toISOString(), label: "dead" }),
      "utf8",
    );
    const runner = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: tmp, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
      getBridge: () => new MockBridge({ delayMs: 2 }),
    });
    const res = runner.start(taskId);
    assert.equal(res.started, true, "dead-pid lease should be reclaimed");
    await runner.waitForIdle(taskId);
    const state = JSON.parse(fs.readFileSync(taskStatePath(tmp, taskId), "utf8"));
    assert.equal(state.status, "DONE");
    assert.equal(fs.existsSync(leasePath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("another process cannot acquire a live lease and delayed release cannot delete its successor", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lease-owner-"));
  try {
    const first = tryAcquireRunLease(root, "demo");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { tryAcquireRunLease } from "${new URL("../lib/fs-lock.mjs", import.meta.url)}";
      const lease = tryAcquireRunLease(process.argv[1], "demo");
      console.log(lease.acquired ? "duplicate" : lease.owner.leaseId);
    `, root], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), first.owner.leaseId);
    fs.rmSync(first.lockPath, { recursive: true });
    const second = tryAcquireRunLease(root, "demo");
    first.release();
    first.release();
    assert.equal(activeRunOwner(root, "demo").leaseId, second.owner.leaseId);
    assert.equal(tryAcquireRunLease(root, "demo").acquired, false);
    second.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
