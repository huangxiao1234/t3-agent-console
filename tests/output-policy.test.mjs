import { snapshotOutputs, validateOutputs } from "../lib/output-validator.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../lib/engine.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { createTaskRunner } from "../lib/runner.mjs";
import { taskDirOf, taskStatePath } from "../lib/workspace.mjs";

async function setup(root, taskId, policy = "strict", prep = () => {}) {
  fs.mkdirSync(path.join(root, ".agents", "roles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".agents", "roles", "analyst.md"), "# analyst\n", "utf8");
  const taskDir = taskDirOf(root, taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const outRel = `.agent-flow/${taskId}/out/s1.md`;
  prep(path.join(root, outRel));
  const plan = {
    employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
    steps: [
      {
        id: "s1",
        title: "output policy step",
        employee: "analyst",
        depends_on: [],
        instructions: "测试",
        inputs: [],
        outputs: [outRel],
        acceptance: ["ok"],
        max_retries: 0,
        output_policy: policy,
      },
    ],
  };
  const planPath = path.join(taskDir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");
  const engine = createEngine();
  await engine.init(root, { taskDir, taskId, request: "output policy", planPath, maxRetries: 0 });
  return { taskDir, engine, outAbs: path.join(root, outRel) };
}

async function run(root, taskId, engine, bridge) {
  const runner = createTaskRunner({
    engine,
    getConfig: () => ({ workspaceRoot: root, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
    getBridge: () => bridge,
  });
  runner.start(taskId);
  await runner.waitForIdle(taskId);
  return JSON.parse(fs.readFileSync(taskStatePath(root, taskId), "utf8"));
}

test("strict output_policy accepts fresh non-empty outputs and records metrics", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "out-strict-ok-"));
  try {
    const taskId = "strict-ok";
    const { engine, taskDir, outAbs } = await setup(tmp, taskId, "strict");
    const state = await run(tmp, taskId, engine, new MockBridge({ delayMs: 2 }));
    assert.equal(state.status, "DONE", JSON.stringify({ status: state.status, last_error: state.last_error }));
    assert.ok(fs.statSync(outAbs).size > 0);
    const events = fs.readFileSync(path.join(taskDir, "console-events.jsonl"), "utf8");
    assert.match(events, /"promptChars":\d+/);
    assert.match(events, /"elapsedMs":\d+/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("strict output_policy rejects stale or empty outputs and does not record experience", async () => {
  for (const [name, prep] of [
    [
      "stale",
      (file) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "old content", "utf8");
        const old = new Date(Date.now() - 60 * 60 * 1000);
        fs.utimesSync(file, old, old);
      },
    ],
    [
      "empty",
      (file) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "", "utf8");
      },
    ],
  ]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `out-strict-${name}-`));
    try {
      const taskId = `strict-${name}`;
      const { engine, taskDir } = await setup(tmp, taskId, "strict", prep);
      class NonMock extends MockBridge {
        constructor() {
          super({ delayMs: 2 });
          this.isMock = false;
        }
      }
      const state = await run(tmp, taskId, engine, new NonMock());
      assert.equal(state.status, "BLOCKED", JSON.stringify({ status: state.status, last_error: state.last_error }));
      const events = fs.readFileSync(path.join(taskDir, "console-events.jsonl"), "utf8");
      assert.match(events, /空文件|非本次生成\/过期/);
      assert.equal(fs.existsSync(path.join(tmp, ".agents/employees")), false, "failed strict output must not record experience");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("invalid output_policy is rejected by engine plan validation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "out-policy-bad-"));
  try {
    await assert.rejects(() => setup(tmp, "strict-bad", "weird"), /output_policy/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("strict output rejects an unchanged file even inside the timestamp tolerance", (t) => {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "strict-snapshot-"));
  t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
  const step = { outputs: ["out"], output_policy: "strict" };
  fs.writeFileSync(path.join(workspaceRoot, "out"), "existing");
  const baseline = snapshotOutputs(workspaceRoot, step);
  const args = { workspaceRoot, step, artifact: "NONE", startedAtMs: Date.now(), baseline };
  assert.equal(validateOutputs(args).missing.length, 1);
  fs.writeFileSync(path.join(workspaceRoot, "out"), "updated content");
  assert.deepEqual(validateOutputs(args).missing, []);
});
