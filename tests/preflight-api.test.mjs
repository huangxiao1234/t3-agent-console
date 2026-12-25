import { tryAcquireRunLease } from "../lib/fs-lock.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createConsoleServer } from "../server.mjs";
import { buildPreflightReport, previewPlanInjection } from "../lib/preflight.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function writeKnowledge(root, id, employee, title, summary) {
  const dir = path.join(root, "knowledge", "demo", "entries");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${id}.md`),
    `<!-- knowledge-meta\n${JSON.stringify({
      id,
      title,
      employee,
      tags: ["demo"],
      created_at: "2026-12-24T00:00:00Z",
      source_file: ".agent-flow/demo/r.md",
    })}\n-->\n# ${title}\n\n## 结论摘要\n\n${summary}\n`,
    "utf8",
  );
}

test("preflight report and plan preview are read-only and report knowledge/role estimates", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-report-"));
  try {
    fs.mkdirSync(path.join(tmp, ".agents", "roles"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".agents", "roles", "custom-role.md"), "# custom\n", "utf8");
    fs.mkdirSync(path.join(tmp, ".agents", "templates"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".agents", "templates", "plans.json"),
      JSON.stringify({ templates: [{ id: "custom-tpl", name: "C", plan: { steps: [] } }] }),
      "utf8",
    );
    writeKnowledge(tmp, "k1", "analyst", "演示知识：部署流程", "部署流程的关键结论摘要。");
    const report = buildPreflightReport({ workspaceRoot: tmp, config: { mode: "mock" }, env: process.env });
    assert.equal(report.ok, true);
    assert.equal(report.workspace.writable, true);
    assert.ok(report.engine?.ok);
    assert.equal(report.engine.mode, "node-in-process");
    assert.ok(report.roles.builtin.includes("analyst.md"));
    assert.ok(report.roles.custom.includes("custom-role.md"));
    assert.deepEqual(report.templates.custom, ["custom-tpl"]);
    assert.equal(report.knowledge.entries, 1);

    const plan = {
      employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
      steps: [
        {
          id: "s1",
          title: "部署流程检查",
          employee: "analyst",
          depends_on: [],
          instructions: "检查演示知识部署流程",
          inputs: [],
          outputs: ["out/s1.md"],
        },
      ],
    };
    const preview = previewPlanInjection({
      workspaceRoot: tmp,
      request: "部署流程",
      plan,
    });
    assert.equal(preview.steps.length, 1);
    assert.equal(preview.steps[0].role_exists, false, "builtin role not copied to workspace yet");
    assert.equal(preview.steps[0].knowledge_entries.length, 1);
    assert.ok(preview.steps[0].knowledge_chars > 0);
    assert.ok(preview.steps[0].estimated_prompt_chars > preview.steps[0].knowledge_chars);
    plan.steps[0].context_policy = "resume";
    const resumed = previewPlanInjection({ workspaceRoot: tmp, plan }).steps[0];
    assert.equal(resumed.context_mode, "resume");
    assert.equal(resumed.knowledge_chars + resumed.employee_memory_chars, 0);
    plan.steps[0].context_policy = "checkpoint";
    assert.ok(previewPlanInjection({ workspaceRoot: tmp, plan }).steps[0].checkpoint_chars > 0);
    assert.equal(fs.existsSync(path.join(tmp, ".agent-flow")), false, "preview must not create task runtime dirs");

    // previewPlanInjection inherits knowledge_mode/knowledge_dirs from employee registry snapshot
    fs.mkdirSync(path.join(tmp, ".agent-flow"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".agent-flow", "employees.json"),
      JSON.stringify({
        schema_version: 2,
        updated_at: "2026-12-25T00:00:00Z",
        employees: {
          analyst: {
            role: "分析师",
            role_file: ".agents/roles/analyst.md",
            threadId: null,
            link: null,
            status: "uninitialized",
            created_at: null,
            last_used_at: null,
            last_task_id: null,
            knowledge_mode: "none",
            knowledge_dirs: [],
          },
        },
      }),
      "utf8",
    );
    const inheritedNone = previewPlanInjection({
      workspaceRoot: tmp,
      request: "部署流程",
      plan: {
        employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
        steps: [{ id: "s1", title: "部署流程检查", employee: "analyst", outputs: ["out/s1.md"] }],
      },
    }).steps[0];
    assert.equal(inheritedNone.knowledge_mode, "none");
    assert.equal(inheritedNone.knowledge_entries.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("server exposes preflight/plan preview and incremental event cursor", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-server-"));
  const workspace = path.join(tmp, "workspace");
  const dataDir = path.join(tmp, "data");
  const env = {
    ...process.env,
    T3_ACP_MCP_ENDPOINT: "",
    T3_ACP_MCP_AUTHORIZATION: "",
    T3_MCP_TOKEN: "",
    AGENT_FLOW_WORKSPACE: workspace,
    AGENT_CONSOLE_MODE: "mock",
  };
  const app = createConsoleServer({ dataDir, env, mockDelayMs: 5 });
  let address;
  try {
    address = await app.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${address.port}`;
    await fetch(`${base}/api/workspace/bootstrap`, { method: "POST" });
    writeKnowledge(workspace, "k1", "analyst", "演示知识：部署流程", "部署流程摘要");
    const preflight = await (await fetch(`${base}/api/preflight`)).json();
    assert.equal(preflight.ok, true);
    assert.equal(preflight.workspace.writable, true);
    assert.ok(preflight.roles.builtin.includes("analyst.md"));

    const plan = {
      employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
      steps: [
        {
          id: "s1",
          title: "部署流程检查",
          employee: "analyst",
          depends_on: [],
          instructions: "检查部署流程",
          outputs: [".agent-flow/preflight-task/out/s1.md"],
          acceptance: ["ok"],
        },
      ],
    };
    const previewRes = await fetch(`${base}/api/plan/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: "部署流程", plan }),
    });
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json();
    assert.equal(preview.steps[0].role_exists, true);
    assert.equal(preview.steps[0].knowledge_entries.length, 1);
    assert.ok(preview.steps[0].estimated_prompt_chars > 0);

    const created = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "preflight-task", request: "部署流程", plan, autoRun: false }),
    });
    assert.equal(created.status, 201);
    const detail = await (await fetch(`${base}/api/tasks/preflight-task?includeEvents=0`)).json();
    assert.equal("events" in detail, false);
    assert.ok(detail.fetchedAt);
    assert.ok(Number.isInteger(detail.stateVersion));

    const lease = tryAcquireRunLease(workspace, "preflight-task");
    try {
      const external = await (await fetch(`${base}/api/tasks/preflight-task`)).json();
      assert.equal(external.running, true);
      assert.equal(external.canStop, false);
      const stop = await fetch(`${base}/api/tasks/preflight-task/stop`, { method: "POST" });
      assert.equal(stop.status, 409);
    } finally {
      lease.release();
    }

    const eventsRes = await fetch(`${base}/api/tasks/preflight-task/events?offset=0&limit=2`);
    const first = await eventsRes.json();
    assert.ok(first.events.length >= 1);
    assert.ok(first.nextOffset > 0);
    const second = await (
      await fetch(`${base}/api/tasks/preflight-task/events?offset=${first.nextOffset}&limit=100`)
    ).json();
    assert.equal(second.reset, false);
  } finally {
    if (address) await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
