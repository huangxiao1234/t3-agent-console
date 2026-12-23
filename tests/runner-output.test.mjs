import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../lib/engine.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { createTaskRunner } from "../lib/runner.mjs";
import { taskDirOf, taskStatePath } from "../lib/workspace.mjs";

async function setup(root, outputs, extra = {}) {
  fs.mkdirSync(path.join(root, ".agents", "roles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".agents", "roles", "analyst.md"), "# analyst\n", "utf8");
  const taskId = "out-task";
  const taskDir = taskDirOf(root, taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const plan = {
    employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
    steps: [
      {
        id: "s1",
        title: "输出校验步骤",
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
  const engine = createEngine();
  await engine.init(root, { taskDir, taskId, request: "output check", planPath, maxRetries: 0 });
  return { taskId, taskDir, engine, planPath };
}

test("plan outputs must be workspace-relative paths", async () => {
  for (const bad of ["/tmp/outside-console-output.md", "../outside.md", "a/../../escape.md"]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "out-path-"));
    try {
      await assert.rejects(() => setup(tmp, [bad]), /工作区内相对路径|越出工作区|相对路径/, bad);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("non-mock bridge PASS with missing output fails and blocks after retry exhaustion", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "out-missing-"));
  try {
    const { taskId, taskDir, engine } = await setup(tmp, [".agent-flow/out-task/out/s1.md"]);
    class NonMockBridge extends MockBridge {
      constructor() {
        super({ delayMs: 5 });
        this.isMock = false;
      }
    }
    const runner = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: tmp, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
      getBridge: () => new NonMockBridge(),
    });
    runner.start(taskId);
    await runner.waitForIdle(taskId);
    const state = JSON.parse(fs.readFileSync(taskStatePath(tmp, taskId), "utf8"));
    assert.equal(state.status, "BLOCKED");
    const events = fs.readFileSync(path.join(taskDir, "console-events.jsonl"), "utf8");
    assert.match(events, /输出文件缺失或越界/);
    assert.equal(fs.existsSync(path.join(tmp, ".agent-flow/out-task/out/s1.md")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("non-mock bridge PASS with artifact outside workspace is rejected", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "out-artifact-"));
  try {
    const { taskId, taskDir, engine } = await setup(tmp, []);
    class EscapeArtifactBridge extends MockBridge {
      constructor() {
        super({ delayMs: 5 });
        this.isMock = false;
      }
      async read() {
        return {
          raw: {},
          lastAssistantText: "",
          protocol: {
            ok: true,
            status: "PASS",
            artifact: "../outside-artifact.md",
            summary: "伪造越界 artifact",
            nextAction: "",
          },
        };
      }
    }
    const runner = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: tmp, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
      getBridge: () => new EscapeArtifactBridge(),
    });
    runner.start(taskId);
    await runner.waitForIdle(taskId);
    const state = JSON.parse(fs.readFileSync(taskStatePath(tmp, taskId), "utf8"));
    assert.equal(state.status, "BLOCKED");
    const events = fs.readFileSync(path.join(taskDir, "console-events.jsonl"), "utf8");
    assert.match(events, /越出工作区/);
    assert.equal(fs.existsSync(path.join(tmp, "outside-artifact.md")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
