import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsoleServer } from "../server.mjs";
import { removeDir } from "./helpers.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 20000, interval = 40, label = "condition" } = {}) {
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

function makeHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-replace-"));
  const workspace = path.join(tmp, "workspace");
  const app = createConsoleServer({
    dataDir: path.join(tmp, "data"),
    mockDelayMs: 5,
    env: {
      ...process.env,
      T3_ACP_MCP_ENDPOINT: "",
      T3_ACP_MCP_AUTHORIZATION: "",
      T3_MCP_TOKEN: "",
      AGENT_FLOW_WORKSPACE: workspace,
      AGENT_CONSOLE_MODE: "mock",
    },
  });
  return { tmp, workspace, app };
}

async function api(base, route, { method = "GET", body } = {}) {
  const res = await fetch(`${base}/api/${route}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

function makePlan() {
  return {
    employees: {
      a: { name: "A", role_file: ".agents/roles/analyst.md" },
      b: { name: "B", role_file: ".agents/roles/analyst.md" },
      c: { name: "C", role_file: ".agents/roles/analyst.md" },
    },
    steps: [
      {
        id: "a",
        title: "A",
        employee: "a",
        depends_on: [],
        instructions: "原始指令",
        outputs: [".agent-flow/<task_id>/handoffs/a.md"],
        max_retries: 0,
        context_policy: "fresh",
      },
      {
        id: "b",
        title: "B",
        employee: "b",
        depends_on: ["a"],
        instructions: "下游",
        outputs: [".agent-flow/<task_id>/handoffs/b.md"],
        max_retries: 0,
      },
      {
        id: "c",
        title: "C",
        employee: "c",
        depends_on: [],
        instructions: "独立分支",
        outputs: [".agent-flow/<task_id>/handoffs/c.md"],
        max_retries: 0,
      },
    ],
  };
}

test("plan replacement resets changed step and dependents, preserves independent branch", async () => {
  const h = makeHarness();
  const { port } = await h.app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  try {
    await api(base, "workspace/bootstrap", { method: "POST", body: {} });
    const created = await api(base, "tasks", {
      method: "POST",
      body: {
        taskId: "replace-cascade",
        request: "计划替换",
        plan: makePlan(),
        maxRetries: 2,
        autoRun: true,
      },
    });
    assert.equal(created.status, 201);
    const done = await waitFor(
      async () => {
        const res = await api(base, "tasks/replace-cascade");
        return res.data.task.status === "DONE" && !res.data.running ? res.data : null;
      },
      { label: "initial task DONE" },
    );
    const cBefore = done.state.steps.find((s) => s.id === "c");
    assert.equal(cBefore.status, "PASS");
    const cHistoryBefore = done.state.history.filter((x) => x.step_id === "c").length;

    const plan2 = makePlan();
    plan2.steps[0].context_policy = "checkpoint";
    const replaced = await api(base, "tasks/replace-cascade/plan", {
      method: "PUT",
      body: { plan: plan2 },
    });
    assert.equal(replaced.status, 200);
    const byId = Object.fromEntries(replaced.data.state.steps.map((s) => [s.id, s]));
    assert.equal(byId.a.status, "PENDING");
    assert.equal(byId.a.context_policy, "checkpoint");
    assert.equal(byId.b.status, "PENDING");
    assert.equal(byId.c.status, "PASS");
    const history = replaced.data.state.plan_history.at(-1);
    assert.deepEqual(history.changed_step_ids, ["a"]);
    assert.deepEqual(history.invalidated_step_ids, ["b"]);
    assert.ok(history.preserved_step_ids.includes("c"));

    const run = await api(base, "tasks/replace-cascade/run", { method: "POST", body: {} });
    assert.equal(run.status, 200);
    const done2 = await waitFor(
      async () => {
        const res = await api(base, "tasks/replace-cascade");
        return res.data.task.status === "DONE" && !res.data.running ? res.data : null;
      },
      { label: "rerun DONE" },
    );
    const cAfter = done2.state.steps.find((s) => s.id === "c");
    assert.equal(cAfter.status, "PASS");
    assert.equal(cAfter.attempt, cBefore.attempt, "independent branch must not rerun");
    assert.equal(
      done2.state.history.filter((x) => x.step_id === "c").length,
      cHistoryBefore,
    );

    const same = await api(base, "tasks/replace-cascade/plan", {
      method: "PUT",
      body: { plan: plan2 },
    });
    assert.equal(same.status, 200);
    assert.equal(same.data.state.status, "DONE");
    assert.equal(same.data.state.steps.every((s) => s.status === "PASS"), true);
  } finally {
    await h.app.close();
    await removeDir(h.tmp);
  }
});
