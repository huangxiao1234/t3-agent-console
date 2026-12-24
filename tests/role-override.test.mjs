import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../lib/engine.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { createTaskRunner } from "../lib/runner.mjs";
import { readJson, registryPathOf, taskDirOf, taskStatePath } from "../lib/workspace.mjs";

async function runTask(root, bridge, { taskId, planRoleFile, stepRoleFile }) {
  const taskDir = taskDirOf(root, taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const step = {
    id: "s1",
    title: `${taskId} step`,
    employee: "analyst",
    depends_on: [],
    instructions: "执行测试",
    inputs: [],
    outputs: [`.agent-flow/${taskId}/out/s1.md`],
    acceptance: ["ok"],
    max_retries: 1,
  };
  if (stepRoleFile) step.role_file = stepRoleFile;
  const plan = {
    employees: { analyst: { name: "分析师", role_file: planRoleFile } },
    steps: [step],
  };
  const planPath = path.join(taskDir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");
  const engine = createEngine();
  await engine.init(root, { taskDir, taskId, request: "role override test", planPath, maxRetries: 1 });
  const runner = createTaskRunner({
    engine,
    getConfig: () => ({ workspaceRoot: root, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
    getBridge: () => bridge,
  });
  runner.start(taskId);
  await runner.waitForIdle(taskId);
  const state = readJson(taskStatePath(root, taskId), "STATE.json");
  assert.equal(state.status, "DONE", JSON.stringify({ status: state.status, last_error: state.last_error }));
  return state;
}

test("step.role_file and plan role_file override per task without mutating registry", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "role-override-"));
  try {
    fs.mkdirSync(path.join(tmp, ".agents", "roles"), { recursive: true });
    for (const name of ["default", "plan1", "plan2", "step"]) {
      fs.writeFileSync(path.join(tmp, ".agents", "roles", `${name}.md`), `# ${name}\n`, "utf8");
    }
    const bridge = new MockBridge({ delayMs: 2 });

    // Task 1: new employee gets plan role as its stored default.
    await runTask(tmp, bridge, {
      taskId: "role-t1",
      planRoleFile: ".agents/roles/plan1.md",
      stepRoleFile: ".agents/roles/step.md",
    });
    let reg = readJson(registryPathOf(tmp), "employees.json");
    assert.equal(reg.employees.analyst.role, "分析师");
    assert.equal(reg.employees.analyst.role_file, ".agents/roles/plan1.md");
    let prompt = bridge.threads.get(reg.employees.analyst.threadId).prompt;
    assert.match(prompt, /\.agents\/roles\/step\.md/);

    // Task 2: step.role_file wins over plan role_file; registry default must stay unchanged.
    await runTask(tmp, bridge, {
      taskId: "role-t2",
      planRoleFile: ".agents/roles/plan2.md",
      stepRoleFile: ".agents/roles/step.md",
    });
    reg = readJson(registryPathOf(tmp), "employees.json");
    assert.equal(reg.employees.analyst.role_file, ".agents/roles/plan1.md", "registry default role must not be overwritten");
    assert.equal(reg.employees.analyst.threadId, "mock:1", "same employee thread should be reused");
    assert.equal(reg.employees.analyst.last_task_id, "role-t2");
    prompt = bridge.threads.get("mock:1").prompt;
    assert.match(prompt, /\.agents\/roles\/step\.md/);
    assert.doesNotMatch(prompt, /\.agents\/roles\/plan2\.md/);

    // Task 3: plan employee role_file overrides registry default even without step.role_file.
    await runTask(tmp, bridge, {
      taskId: "role-t3",
      planRoleFile: ".agents/roles/plan2.md",
      stepRoleFile: "",
    });
    reg = readJson(registryPathOf(tmp), "employees.json");
    assert.equal(reg.employees.analyst.role_file, ".agents/roles/plan1.md");
    prompt = bridge.threads.get("mock:1").prompt;
    assert.match(prompt, /\.agents\/roles\/plan2\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing effective role_file fails clearly without overwriting registry", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "role-missing-"));
  try {
    fs.mkdirSync(path.join(tmp, ".agents", "roles"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".agents", "roles", "default.md"), "# default\n", "utf8");
    const taskId = "role-missing-t";
    const taskDir = taskDirOf(tmp, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    const plan = {
      employees: { analyst: { name: "分析师", role_file: ".agents/roles/default.md" } },
      steps: [
        {
          id: "s1",
          title: "bad step role",
          employee: "analyst",
          depends_on: [],
          instructions: "x",
          inputs: [],
          outputs: [".agent-flow/role-missing-t/out/s1.md"],
          acceptance: ["ok"],
          max_retries: 0,
          role_file: ".agents/roles/does-not-exist.md",
        },
      ],
    };
    const planPath = path.join(taskDir, "plan.json");
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");
    const engine = createEngine();
    await engine.init(tmp, { taskDir, taskId, request: "missing role", planPath, maxRetries: 0 });
    const bridge = new MockBridge({ delayMs: 2 });
    const runner = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: tmp, mode: "mock", waitTimeoutMs: 5000, parentRetryMs: 50 }),
      getBridge: () => bridge,
    });
    runner.start(taskId);
    await runner.waitForIdle(taskId);
    const state = readJson(taskStatePath(tmp, taskId), "STATE.json");
    assert.equal(state.status, "BLOCKED");
    assert.match(state.last_error || "", /角色规范文件不存在|does-not-exist\.md/);
    if (fs.existsSync(registryPathOf(tmp))) {
      const reg = readJson(registryPathOf(tmp), "employees.json");
      assert.equal(reg.employees?.analyst?.role_file ?? ".agents/roles/default.md", ".agents/roles/default.md");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
