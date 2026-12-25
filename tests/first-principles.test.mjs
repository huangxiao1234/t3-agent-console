import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createEngine } from "../lib/engine.mjs";
import { createEmployeeRegistry } from "../lib/employee-registry.mjs";
import { createTaskRunner } from "../lib/runner.mjs";
import { T3CliBridge } from "../lib/t3-cli-bridge.mjs";
import { T3Bridge } from "../lib/t3-bridge.mjs";
import { readJson, taskDirOf, taskStatePath } from "../lib/workspace.mjs";
import { removeDir } from "./helpers.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

test("pure-Node engine supports full DAG lifecycle, plan replace, approval and environmentId", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dag-node-"));
  try {
    const engine = createEngine();
    const taskDir = taskDirOf(root, "node-dag");
    fs.mkdirSync(taskDir, { recursive: true });
    const planPath = path.join(taskDir, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        employees: {
          a: { name: "A", role_file: ".agents/roles/a.md", environmentId: "env-remote-1" },
          b: { name: "B", role_file: ".agents/roles/b.md" },
        },
        steps: [
          { id: "s1", employee: "a", outputs: ["out/s1.md"], max_retries: 1 },
          { id: "s2", employee: "b", depends_on: ["s1"], outputs: ["out/s2.md"], max_retries: 0 },
        ],
      }),
      "utf8",
    );
    const init = await engine.init(root, { taskDir, taskId: "node-dag", request: "node engine", planPath, maxRetries: 1 });
    assert.equal(init.task_status, "RUNNING");

    const started = await engine.start(root, taskDir, "s1", "d1");
    assert.equal(started.attempt, 1);
    await assert.rejects(
      () => engine.finish(root, taskDir, { step: "s1", result: "PASS", summary: "stale", dispatchId: "wrong" }),
      /派发 ID 不匹配/,
    );
    const retried = await engine.finish(root, taskDir, { step: "s1", result: "FAIL", summary: "boom", dispatchId: "d1" });
    assert.equal(retried.retried, true);
    assert.equal(retried.step_status, "PENDING");

    await engine.start(root, taskDir, "s1", "d2");
    await engine.finish(root, taskDir, { step: "s1", result: "PASS", summary: "ok", artifacts: ["out/s1.md"], dispatchId: "d2" });
    const ready = await engine.ready(root, taskDir);
    assert.deepEqual(ready.ready.map((s) => s.id), ["s2"]);

    // Plan replace preserves s1 and adds s3
    const plan2 = path.join(taskDir, "plan2.json");
    fs.writeFileSync(
      plan2,
      JSON.stringify({
        employees: {
          a: { name: "A", role_file: ".agents/roles/a.md", environmentId: "env-remote-1" },
          b: { name: "B", role_file: ".agents/roles/b.md" },
        },
        steps: [
          { id: "s1", employee: "a", outputs: ["out/s1.md"], max_retries: 1 },
          { id: "s2", employee: "b", depends_on: ["s1"], outputs: ["out/s2.md"], max_retries: 0 },
          { id: "s3", employee: "a", depends_on: ["s1"], outputs: ["out/s3.md"], max_retries: 0 },
        ],
      }),
      "utf8",
    );
    await engine.plan(root, taskDir, plan2, true);
    const status = await engine.status(root, taskDir);
    assert.equal(status.plan_employees.a.environmentId, "env-remote-1");
    assert.equal(status.steps.find((s) => s.id === "s1").status, "PASS");
    assert.deepEqual(status.ready.sort(), ["s2", "s3"]);

    const validated = await engine.validate(root, taskDir);
    assert.equal(validated.valid, true);
  } finally {
    await removeDir(root);
  }
});

test("employee auto-rotates after rotateAfterRuns, archives old thread and logs cost ledger", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "emp-rotate-"));
  try {
    fs.mkdirSync(path.join(root, ".agents", "roles"), { recursive: true });
    fs.writeFileSync(path.join(root, ".agents", "roles", "worker.md"), "# worker\n", "utf8");
    const engine = createEngine();
    const registry = createEmployeeRegistry();
    let launchedCount = 0;
    const bridge = {
      mode: "t3",
      transport: "cli",
      isMock: false,
      supportsRunId: true,
      supportsFreshContext: false,
      async launch({ title }) {
        launchedCount += 1;
        return {
          threadId: `cli:t-${launchedCount}`,
          link: `https://app.t3.codes/threads/e/t-${launchedCount}`,
          runId: `run-${launchedCount}`,
        };
      },
      async send({ threadId }) {
        return { threadId, runId: `run-send-${Date.now()}`, delivery: "started" };
      },
      async wait({ threadId }) {
        return { threadId, status: "completed", timedOut: false };
      },
      async read() {
        return {
          raw: {},
          items: [],
          lastAssistantText: "STATUS: PASS\nARTIFACT: NONE\nSUMMARY: ok\nNEXT_ACTION: done",
          protocol: { ok: true, status: "PASS", artifact: "NONE", summary: "ok", nextAction: "done" },
        };
      },
    };
    const runner = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: root, mode: "t3", waitTimeoutMs: 5000, rotateAfterRuns: 2 }),
      getBridge: () => bridge,
    });

    const runTask = async (taskId) => {
      const taskDir = taskDirOf(root, taskId);
      fs.mkdirSync(taskDir, { recursive: true });
      const planPath = path.join(taskDir, "plan.json");
      fs.writeFileSync(
        planPath,
        JSON.stringify({
          employees: { worker: { name: "员工", role_file: ".agents/roles/worker.md" } },
          steps: [{ id: "s1", employee: "worker", outputs: [], acceptance: ["ok"], max_retries: 0 }],
        }),
        "utf8",
      );
      await engine.init(root, { taskDir, taskId, request: taskId, planPath, maxRetries: 0 });
      runner.start(taskId);
      await runner.waitForIdle(taskId);
      assert.equal(readJson(taskStatePath(root, taskId), "STATE.json").status, "DONE");
    };

    await runTask("t1"); // launch t-1 (run_count=1)
    await runTask("t2"); // send t-1 (run_count=2)
    await runTask("t3"); // hits rotateAfterRuns=2 -> archive t-1, launch t-2!

    assert.equal(launchedCount, 2);
    const snap = await registry.getEmployeeSnapshot(root, "worker", { role_file: ".agents/roles/worker.md" });
    assert.equal(snap.threadId, "cli:t-2");
    assert.equal(snap.run_count, 1);
    assert.equal(snap.archived_threads.length, 1);
    assert.equal(snap.archived_threads[0].threadId, "cli:t-1");

    const logFile = path.join(root, ".agents", "employees", "worker", "log.jsonl");
    const entries = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(entries.length, 3);
    assert.ok(entries[0].prompt_chars > 0);
    assert.equal(entries[1].compact, true);
    assert.equal(entries[2].rotated, true);

    const { stdout: statsOut } = await execFileAsync(
      process.execPath,
      [path.join(ROOT, "scripts", "employee.mjs"), "stats", "--workspace", root, "--id", "worker", "--json"],
      { encoding: "utf8" },
    );
    const stats = JSON.parse(statsOut).stats[0];
    assert.equal(stats.steps, 3);
    assert.equal(stats.compact_count, 1);
    assert.equal(stats.rotated_count, 1);
    assert.ok(stats.avg_prompt_chars > 0);
  } finally {
    await removeDir(root);
  }
});

test("remote environmentId routes on MCP bridge and fails loudly on localhost CLI bridge", async () => {
  const cliBridge = new T3CliBridge({
    transport: "cli",
    projectId: "proj-1",
    environmentId: "env-local",
    cliImpl: async () => [],
  });
  await assert.rejects(
    () => cliBridge.send({ threadId: "t-remote", message: "hi", environmentId: "env-remote" }),
    /无法路由到远程 environmentId=env-remote/,
  );

  const calls = [];
  const mcpBridge = new T3Bridge({
    endpoint: "http://127.0.0.1:1/mcp",
    authorization: "Bearer test",
    environmentId: "env-local",
  });
  mcpBridge.contextCache = {
    environmentId: "env-local",
    currentThreadId: "boss-local",
    currentThreadTitle: "Boss",
    projectId: "proj-1",
  };
  mcpBridge.client = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "t3_thread_launch") return { threadId: "remote:1" };
      if (name === "t3_thread_read") return { items: [] };
      return { ok: true, status: "completed" };
    },
  };
  await mcpBridge.launch({ title: "Remote Worker", message: "hi", environmentId: "env-remote" });
  await mcpBridge.send({ threadId: "remote:1", message: "go", environmentId: "env-remote" });
  await mcpBridge.wait({ threadId: "remote:1", environmentId: "env-remote" });
  await mcpBridge.read({ threadId: "remote:1", environmentId: "env-remote" });
  await mcpBridge.interrupt({ threadId: "remote:1", environmentId: "env-remote" });
  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.equal(call.args.environmentId, "env-remote");
  }
  assert.equal(calls[0].args.delegatedFrom, undefined, "cross-env launch must not attach local delegatedFrom");
});
