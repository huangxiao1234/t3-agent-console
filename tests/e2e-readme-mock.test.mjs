import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw new Error(`${init?.method || "GET"} ${url} -> ${res.status}: ${text}`);
  return data;
}

async function waitFor(fn, { timeout = 30000, interval = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

test("README quick-start mock E2E: fresh process, external workspace, content team 4-step workflow", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "console-e2e-"));
  const workspace = path.join(tmp, "workspace");
  const dataDir = path.join(tmp, "data");
  const logFile = path.join(tmp, "server.log");
  fs.mkdirSync(path.join(workspace, ".agents", "roles"), { recursive: true });
  fs.mkdirSync(path.join(workspace, ".agents", "templates"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  for (const role of ["content-editor", "copywriter", "content-manager", "data-reviewer"]) {
    fs.writeFileSync(path.join(workspace, ".agents", "roles", `${role}.md`), `# ${role}\n`, "utf8");
  }
  const steps = [
    ["edit", "content-editor", "剪辑"],
    ["copy", "copywriter", "文案"],
    ["manage", "content-manager", "内容管理"],
    ["review", "data-reviewer", "数据复盘"],
  ];
  const plan = {
    employees: Object.fromEntries(
      steps.map(([, emp, name]) => [emp, { name, role_file: `.agents/roles/${emp}.md` }]),
    ),
    steps: steps.map(([id, emp, name], index) => ({
      id,
      title: name,
      employee: emp,
      depends_on: index === 0 ? [] : [steps[index - 1][0]],
      instructions: `执行${name}`,
      inputs: index === 0 ? [] : [`.agent-flow/content-team-e2e-1/handoffs/${steps[index - 1][0]}.md`],
      outputs: [`.agent-flow/content-team-e2e-1/handoffs/${id}.md`],
      acceptance: ["产物存在"],
      max_retries: 1,
    })),
  };
  fs.writeFileSync(
    path.join(workspace, ".agents", "templates", "plans.json"),
    JSON.stringify({ templates: [{ id: "content-team", name: "内容团队", plan }] }, null, 2),
    "utf8",
  );

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [path.join(ROOT, "server.mjs")], {
    cwd: ROOT,
    env: {
      ...process.env,
      AGENT_CONSOLE_MODE: "mock",
      AGENT_FLOW_WORKSPACE: workspace,
      AGENT_CONSOLE_DATA: dataDir,
      PORT: String(port),
      HOST: "127.0.0.1",
      T3_ACP_MCP_ENDPOINT: "",
      T3_ACP_MCP_AUTHORIZATION: "",
      T3_MCP_TOKEN: "",
    },
    stdio: ["ignore", logFd, logFd],
  });
  try {
    await waitFor(async () => (await fetchJson(`${base}/api/health`)).ok, { label: "server health" });
    const templates = await fetchJson(`${base}/api/templates`);
    assert.deepEqual(
      templates.templates.map((t) => t.id),
      ["two-step", "three-step", "four-parallel", "content-team"],
    );
    assert.deepEqual(templates.custom_templates, ["content-team"]);
    assert.equal(templates.roles.length, 11);

    const created = await fetchJson(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "content-team-e2e-1",
        request: "创作内容并复盘",
        maxRetries: 2,
        plan,
        autoRun: true,
      }),
    });
    assert.equal(created.autoRunStarted, true);
    const done = await waitFor(
      async () => {
        const d = await fetchJson(`${base}/api/tasks/content-team-e2e-1`);
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "content team task DONE" },
    );
    assert.deepEqual(
      done.state.steps.map((s) => `${s.id}:${s.status}:${s.retry_count}`),
      ["edit:PASS:0", "copy:PASS:0", "manage:PASS:0", "review:PASS:0"],
    );
    const eventMessages = done.events.map((e) => e.message);
    const startOrder = eventMessages
      .filter((m) => m.startsWith("开始步骤 "))
      .map((m) => (m.match(/^开始步骤 ([^（(\s]+)/) || [])[1]);
    assert.deepEqual(startOrder, ["edit", "copy", "manage", "review"]);
    for (const [id] of steps) {
      const file = path.join(workspace, ".agent-flow/content-team-e2e-1/handoffs", `${id}.md`);
      assert.ok(fs.existsSync(file), `missing output ${id}`);
      assert.ok(fs.statSync(file).size > 0);
    }
    const emp = await fetchJson(`${base}/api/employees`);
    assert.equal(emp.validation.valid, true);
    assert.equal(emp.employees.length, 4);
    assert.equal(emp.employees.every((e) => e.status === "active" && String(e.threadId).startsWith("mock:")), true);
    for (const [, employee] of steps) {
      const dir = path.join(workspace, ".agents", "employees", employee);
      assert.ok(fs.existsSync(path.join(dir, "memory.md")));
      assert.ok(fs.existsSync(path.join(dir, "task-index.md")));
      assert.match(fs.readFileSync(path.join(dir, "task-index.md"), "utf8"), /content-team-e2e-1/);
    }
    assert.ok(eventMessages.some((m) => m.includes("已更新员工") && m.includes("长期经验包")));

    // Reuse employee thread on a second task in the same workspace
    const reusePlan = {
      employees: { "content-editor": { name: "剪辑", role_file: ".agents/roles/content-editor.md" } },
      steps: [
        {
          id: "edit-2",
          title: "二次剪辑",
          employee: "content-editor",
          depends_on: [],
          instructions: "继续剪辑",
          inputs: [],
          outputs: [".agent-flow/content-team-e2e-2/handoffs/edit-2.md"],
          acceptance: ["产物存在"],
          max_retries: 1,
        },
      ],
    };
    await fetchJson(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "content-team-e2e-2",
        request: "复用员工",
        maxRetries: 1,
        plan: reusePlan,
        autoRun: true,
      }),
    });
    const done2 = await waitFor(
      async () => {
        const d = await fetchJson(`${base}/api/tasks/content-team-e2e-2`);
        return d.task.status === "DONE" && !d.running ? d : null;
      },
      { label: "second task DONE" },
    );
    assert.ok(
      done2.events.some(
        (e) =>
          e.message.includes("复用员工线程 content-editor") &&
          e.freshContext === true &&
          e.employeeMemoryInjected === true,
      ),
    );
    assert.ok(fs.readFileSync(path.join(workspace, ".agents/employees/content-editor/task-index.md"), "utf8").includes("content-team-e2e-2"));

    // Invalid cycle rejected without task directory
    const cycleRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "content-team-cycle",
        request: "bad",
        plan: {
          steps: [
            { id: "a", employee: "x", depends_on: ["b"] },
            { id: "b", employee: "y", depends_on: ["a"] },
          ],
        },
      }),
    });
    assert.equal(cycleRes.status, 400);
    assert.equal(fs.existsSync(path.join(workspace, ".agent-flow/content-team-cycle")), false);

    // Running against an external workspace must not create runtime dirs in console repo
    for (const dir of [".agent-flow", ".agents", "knowledge"]) {
      assert.equal(fs.existsSync(path.join(ROOT, dir)), false, `console repo polluted by ${dir}`);
    }
  } finally {
    try {
      fs.closeSync(logFd);
    } catch {
      // ignore
    }
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      child.on("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
