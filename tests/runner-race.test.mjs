import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../lib/engine.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { createTaskRunner } from "../lib/runner.mjs";
import { taskDirOf, taskStatePath } from "../lib/workspace.mjs";

test("runner re-checks ready steps when readiness result is stale empty", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runner-race-"));
  const root = tmp;
  try {
    fs.mkdirSync(path.join(root, ".agents", "roles"), { recursive: true });
    fs.writeFileSync(path.join(root, ".agents", "roles", "analyst.md"), "# analyst\n", "utf8");
    const taskId = "race-task";
    const taskDir = taskDirOf(root, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    const plan = {
      employees: {
        a: { name: "A", role_file: ".agents/roles/analyst.md" },
        b: { name: "B", role_file: ".agents/roles/analyst.md" },
      },
      steps: [
        {
          id: "s1",
          title: "step 1",
          employee: "a",
          depends_on: [],
          instructions: "s1",
          inputs: [],
          outputs: [".agent-flow/race-task/out/s1.md"],
          acceptance: ["s1 done"],
          max_retries: 1,
        },
        {
          id: "s2",
          title: "step 2",
          employee: "b",
          depends_on: ["s1"],
          instructions: "s2",
          inputs: [],
          outputs: [".agent-flow/race-task/out/s2.md"],
          acceptance: ["s2 done"],
          max_retries: 1,
        },
      ],
    };
    const planPath = path.join(taskDir, "plan.json");
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");
    const realEngine = createEngine();
    await realEngine.init(root, { taskDir, taskId, request: "race regression", planPath, maxRetries: 1 });

    // Simulate the race: the first readiness probe (while the last worker's
    // finish is in flight) returns an empty ready list, while the task state is
    // still RUNNING and s1 is actually ready. The runner must re-check ready
    // instead of declaring the run idle and stopping.
    let readyCalls = 0;
    const flakyEngine = {
      ...realEngine,
      async ready(workspaceRoot, dir) {
        readyCalls += 1;
        if (readyCalls === 1) return { ready: [], task_status: "RUNNING" };
        return realEngine.ready(workspaceRoot, dir);
      },
    };

    const bridge = new MockBridge({ delayMs: 5 });
    const runner = createTaskRunner({
      engine: flakyEngine,
      getConfig: () => ({ workspaceRoot: root, mode: "mock", waitTimeoutMs: 5000 }),
      getBridge: () => bridge,
    });
    const started = runner.start(taskId);
    assert.equal(started.started, true);
    await runner.waitForIdle(taskId);

    const state = JSON.parse(fs.readFileSync(taskStatePath(root, taskId), "utf8"));
    assert.equal(state.status, "DONE", JSON.stringify({ status: state.status, last_error: state.last_error }));
    assert.deepEqual(state.steps.map((s) => `${s.id}:${s.status}`), ["s1:PASS", "s2:PASS"]);
    assert.ok(readyCalls >= 2, "runner must issue a follow-up ready probe after a stale empty result");
    assert.ok(fs.existsSync(path.join(root, ".agent-flow/race-task/out/s1.md")));
    assert.ok(fs.existsSync(path.join(root, ".agent-flow/race-task/out/s2.md")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
