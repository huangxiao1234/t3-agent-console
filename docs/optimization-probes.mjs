// Baseline observations for optimization-plan.md. No live T3 connection.
// Run from the repo root. Set PYTHON to the interpreter if python3 is unavailable.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConsoleServer } from "../server.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { readJson, taskStatePath } from "../lib/workspace.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-console-probes-"));
const root = path.join(tmp, "workspace");
const state = (id) => readJson(taskStatePath(root, id));
const observations = {};

class ProbeBridge extends MockBridge {
  async wait(args) {
    const result = await super.wait(args);
    // The reply exists on the thread, but the runner has not read it yet.
    if (this.onFirstReply) {
      this.onFirstReply();
      this.onFirstReply = null;
    }
    return result;
  }

  async read(args) {
    if (this.needsApproval) {
      return { protocol: { ok: true, status: "BLOCKED", summary: "needs approval" } };
    }
    return super.read(args);
  }

  async send(args) {
    if (this.needsApproval) throw new Error("parent_not_active");
    return super.send(args);
  }
}

const bridge = new ProbeBridge({ delayMs: 2 });
const app = createConsoleServer({
  dataDir: path.join(tmp, "data"),
  env: { AGENT_CONSOLE_MODE: "mock", AGENT_FLOW_WORKSPACE: root },
  mockBridge: bridge,
});

try {
  const { port } = await app.listen(0, "127.0.0.1");
  async function api(route, body, method = body ? "POST" : "GET") {
    const response = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`${route}: ${response.status} ${data.error}`);
    return data;
  }
  async function create(taskId, steps) {
    const plan = { steps: steps.map((s) => ({ employee: "analyst", ...s })) };
    await api("tasks", { taskId, request: taskId, plan, autoRun: false });
    return plan;
  }
  async function run(id) {
    app.runner.start(id);
    await app.runner.waitForIdle(id);
    return state(id);
  }
  await api("workspace/bootstrap", {});

  await create("one", [{ id: "alpha" }]);
  await create("two", [{ id: "beta" }]);
  bridge.onFirstReply = () => app.runner.stop("one");
  const paused = await run("one");
  const second = await run("two");
  const resumed = await run("one");
  observations.resume = {
    pausedStep: paused.steps[0].status,
    secondSummary: second.steps[0].summary,
    resumedTask: resumed.status,
    resumedStep: resumed.steps[0].id,
    resumedSummary: resumed.steps[0].summary,
  };

  const plan = await create("replace", [
    { id: "a", context_policy: "fresh" },
    { id: "b", depends_on: ["a"] },
  ]);
  await run("replace");
  plan.steps[0].context_policy = "checkpoint";
  await api("tasks/replace/plan", { plan }, "PUT");
  observations.savedPolicy = state("replace").steps[0].context_policy;
  plan.steps[0].instructions = "new requirements";
  await api("tasks/replace/plan", { plan }, "PUT");
  observations.afterEdit = state("replace").steps.map((s) => [s.id, s.status]);
  const rerun = await run("replace");
  observations.rerun = { status: rerun.status, history: rerun.history.map((h) => h.step_id) };

  // Disable the runner's placeholder writer. The bridge remains a local fake.
  bridge.isMock = false;
  for (const [id, contents] of [["old", "old content"], ["empty", ""]]) {
    const file = `${id}.md`;
    const output = path.join(root, file);
    fs.writeFileSync(output, contents);
    await create(id, [{ id: "check", outputs: [file], max_retries: 0 }]);
    const result = await run(id);
    observations[id] = {
      status: result.status,
      unchanged: fs.readFileSync(output, "utf8") === contents,
    };
  }
  bridge.isMock = true;

  bridge.needsApproval = true;
  await create("approval", [{ id: "review", employee: "reviewer" }]);
  const before = await run("approval");
  const decision = await api("tasks/approval/approve", { decision: "approved" });
  const after = await api("tasks/approval");
  observations.approval = {
    before: before.status,
    resumed: decision.resumed,
    warning: decision.warning,
    after: after.state.status,
    running: after.running,
    pending: after.state.approval.pending,
    parentWait: after.parent_wait,
  };
  console.log(JSON.stringify(observations, null, 2));
} finally {
  for (const id of app.runner.listRunning()) app.runner.stop(id);
  await Promise.all(app.runner.listRunning().map((id) => app.runner.waitForIdle(id)));
  if (app.server.listening) await app.close();
  // Only remove the directory created by mkdtempSync above.
  if (path.dirname(tmp) === path.resolve(os.tmpdir()) && path.basename(tmp).startsWith("t3-console-probes-")) {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
