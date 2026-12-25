import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createConsoleServer } from "../server.mjs";
import { removeDir } from "./helpers.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

test("employee CLI and API bind/retire protect active bindings unless forced", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-emp-bind-"));
  const workspace = path.join(tmp, "ws");
  const dataDir = path.join(tmp, "data");
  const app = createConsoleServer({
    dataDir,
    env: {
      ...process.env,
      T3_ACP_MCP_ENDPOINT: "",
      T3_ACP_MCP_AUTHORIZATION: "",
      T3_MCP_TOKEN: "",
      AGENT_FLOW_WORKSPACE: workspace,
      AGENT_CONSOLE_MODE: "mock",
    },
  });
  const addr = await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    await fetch(`${base}/api/workspace/bootstrap`, { method: "POST", body: "{}" });

    const bind1 = await fetch(`${base}/api/employees/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        employeeId: "designer",
        threadId: "thread-d1",
        role: "设计师",
        roleFile: ".agents/roles/designer.md",
      }),
    });
    assert.equal(bind1.status, 200);
    const b1 = await bind1.json();
    assert.equal(b1.employee.threadId, "thread-d1");
    assert.equal(b1.employee.status, "active");

    // Rebinding active employee to a different thread without force returns 409
    const conflict = await fetch(`${base}/api/employees/bind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ employeeId: "designer", threadId: "thread-d2" }),
    });
    assert.equal(conflict.status, 409);

    // CLI bind --force replaces the binding cleanly
    const { stdout: out } = await execFileAsync(
      process.execPath,
      [
        path.join(ROOT, "scripts", "employee.mjs"),
        "bind",
        "--workspace",
        workspace,
        "--id",
        "designer",
        "--thread",
        "thread-d2",
        "--force",
        "--json",
      ],
      { encoding: "utf8" },
    );
    assert.equal(JSON.parse(out).employee.threadId, "thread-d2");

    // CLI list sees updated binding and full observability fields
    const { stdout: listOut } = await execFileAsync(
      process.execPath,
      [path.join(ROOT, "scripts", "employee.mjs"), "list", "--workspace", workspace, "--json"],
      { encoding: "utf8" },
    );
    const designer = JSON.parse(listOut).employees.find((e) => e.employee_id === "designer");
    assert.equal(designer.threadId, "thread-d2");
    assert.equal(designer.knowledge_mode, "auto");
    assert.deepEqual(designer.knowledge_dirs, []);
    assert.equal(designer.environmentId, "");
    assert.equal(designer.run_count, 0);
    assert.equal(designer.archived_count, 0);

    // GET /api/employees exposes the same metadata fields
    const apiEmps = await (await fetch(`${base}/api/employees`)).json();
    const apiDesigner = apiEmps.employees.find((e) => e.employee_id === "designer");
    assert.equal(apiDesigner.knowledge_mode, "auto");
    assert.deepEqual(apiDesigner.knowledge_dirs, []);
    assert.equal(apiDesigner.environmentId, "");
    assert.equal(apiDesigner.run_count, 0);
    assert.deepEqual(apiDesigner.archived_threads, []);

    // Retire via API keeps threadId for audit and sets status=retired
    const retire = await fetch(`${base}/api/employees/retire`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ employeeId: "designer" }),
    });
    assert.equal(retire.status, 200);
    const retired = await retire.json();
    assert.equal(retired.employee.status, "retired");
    assert.equal(retired.employee.threadId, "thread-d2");
  } finally {
    await app.close();
    await removeDir(tmp);
  }
});

test("dispatch CLI submits task immediately and queries status against mock server", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-dispatch-cli-"));
  const workspace = path.join(tmp, "ws");
  const dataDir = path.join(tmp, "data");
  const planPath = path.join(tmp, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
      steps: [
        {
          id: "s1",
          title: "分析",
          employee: "analyst",
          depends_on: [],
          outputs: [".agent-flow/<task_id>/handoffs/s1.md"],
          acceptance: ["exists"],
        },
      ],
    }),
    "utf8",
  );
  const app = createConsoleServer({
    dataDir,
    mockDelayMs: 10,
    env: {
      ...process.env,
      T3_ACP_MCP_ENDPOINT: "",
      T3_ACP_MCP_AUTHORIZATION: "",
      T3_MCP_TOKEN: "",
      AGENT_FLOW_WORKSPACE: workspace,
      AGENT_CONSOLE_MODE: "mock",
    },
  });
  const addr = await app.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${addr.port}`;
  try {
    await fetch(`${url}/api/workspace/bootstrap`, { method: "POST", body: "{}" });
    const { stdout: submitRaw } = await execFileAsync(
      process.execPath,
      [
        path.join(ROOT, "scripts", "dispatch.mjs"),
        "submit",
        "--url",
        url,
        "--plan",
        planPath,
        "--request",
        "快速测试派活",
        "--task-id",
        "dispatch-test-1",
        "--json",
      ],
      { encoding: "utf8" },
    );
    const submitted = JSON.parse(submitRaw);
    assert.equal(submitted.accepted, true);
    assert.equal(submitted.taskId, "dispatch-test-1");
    assert.equal(submitted.autoRunStarted, true);
    assert.deepEqual(submitted.employees, ["analyst"]);

    await app.runner.waitForIdle("dispatch-test-1");
    const { stdout: statusRaw } = await execFileAsync(
      process.execPath,
      [
        path.join(ROOT, "scripts", "dispatch.mjs"),
        "status",
        "--url",
        url,
        "--task",
        "dispatch-test-1",
        "--json",
      ],
      { encoding: "utf8" },
    );
    assert.equal(JSON.parse(statusRaw).task.status, "DONE");
  } finally {
    await app.close();
    await removeDir(tmp);
  }
});

test("install-skill CLI installs SKILL.md safely and protects edits unless --force", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-skill-install-"));
  try {
    const targetDir = path.join(tmp, "skills");
    const script = path.join(ROOT, "scripts", "install-skill.mjs");
    await execFileAsync(process.execPath, [script, "--dir", targetDir], { encoding: "utf8" });
    const installed = path.join(targetDir, "t3-agent-console", "SKILL.md");
    assert.ok(fs.existsSync(installed));
    assert.match(fs.readFileSync(installed, "utf8"), /^---\r?\nname: t3-agent-console/m);

    // Idempotent second run
    const second = await execFileAsync(process.execPath, [script, "--dir", targetDir], { encoding: "utf8" });
    assert.match(second.stdout, /已是最新/);

    // Modified file rejected without --force, updated with --force
    fs.writeFileSync(installed, "custom edits\n", "utf8");
    await assert.rejects(
      () => execFileAsync(process.execPath, [script, "--dir", targetDir], { encoding: "utf8" }),
      /已存在且内容不同/,
    );
    await execFileAsync(process.execPath, [script, "--dir", targetDir, "--force"], { encoding: "utf8" });
    assert.match(fs.readFileSync(installed, "utf8"), /^---\r?\nname: t3-agent-console/m);
  } finally {
    await removeDir(tmp);
  }
});
