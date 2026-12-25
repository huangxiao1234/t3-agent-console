#!/usr/bin/env node
/**
 * Live isolated smoke test for official T3 CLI (`cli`) and Workflow (`workflow`) transports.
 *
 * Default: skipped. Enable with AGENT_CONSOLE_LIVE_T3_CLI=1.
 * Launches an isolated temporary `t3 serve` with its own T3CODE_HOME and project so it
 * never modifies the user's running T3 Code desktop instance or settings.
 *
 * Env:
 *   AGENT_CONSOLE_LIVE_T3_CLI=1            required to run
 *   AGENT_CONSOLE_T3_PROVIDER=<id>         required when isolated project has no default model
 *   AGENT_CONSOLE_T3_MODEL=<slug>          required with provider
 *   AGENT_CONSOLE_CLI_SMOKE_TRANSPORTS=cli,workflow
 *   AGENT_CONSOLE_CLI_SMOKE_TIMEOUT_MS=180000
 *   AGENT_CONSOLE_CLI_SMOKE_KEEP=1         keep temp dir for debugging
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createConsoleServer } from "../server.mjs";
import { createCli } from "../lib/t3-cli.mjs";
import { readDispatch } from "../lib/dispatch-state.mjs";

const CONSOLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENABLED = process.env.AGENT_CONSOLE_LIVE_T3_CLI === "1";
const KEEP = process.env.AGENT_CONSOLE_CLI_SMOKE_KEEP === "1";
const TIMEOUT_MS = Math.max(30000, Number(process.env.AGENT_CONSOLE_CLI_SMOKE_TIMEOUT_MS || 180000));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ROLE_MD = `# CLI Smoke Worker

你是用于验证官方 T3 CLI 与 Workflow 通道的临时员工。严格遵守：
- 只完成当前步骤要求的最小工作。
- 必须真实写入步骤要求的输出文件（如要求先请求审批且收到的消息不是以“用户已批准审批请求”开头，则不写文件并直接返回 STATUS: BLOCKED）。
- 结束时只回复严格四行协议（不超过 200 字）：
  STATUS: PASS | FAIL | BLOCKED
  ARTIFACT: <主要输出文件路径；无产物写 NONE>
  SUMMARY: <简短结论>
  NEXT_ACTION: <下一步建议>
`;

async function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitFor(fn, { timeout = TIMEOUT_MS, interval = 400, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
      last = null;
    } catch (error) {
      last = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${last.message}` : ""}`);
}

function resolveT3Launcher(env) {
  if (env.AGENT_CONSOLE_T3_BIN) return [env.AGENT_CONSOLE_T3_BIN, []];
  if (process.platform !== "win32") return ["t3", []];
  const cmdFile = path.join(os.homedir(), ".t3", "bin", "t3.cmd");
  if (fs.existsSync(cmdFile)) {
    const match = fs.readFileSync(cmdFile, "utf8").match(/^"([^"\r\n]+\.exe)" "([^"\r\n]+[\\/]bin\.mjs)" %\*/im);
    if (match && fs.existsSync(match[1])) {
      return [
        match[1],
        [match[2]],
        { ELECTRON_RUN_AS_NODE: "1", T3CODE_DESKTOP_CLI_LAUNCHER: "1", T3CODE_CLI_PATH: cmdFile },
      ];
    }
  }
  return ["t3.exe", []];
}

async function startIsolatedT3Server({ isoDir, projectDir, port }) {
  const userdata = path.join(isoDir, "userdata");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(userdata, { recursive: true });
  fs.writeFileSync(path.join(userdata, "settings.json"), JSON.stringify({ workflowsEnabled: true }), "utf8");

  const workflowSrc = path.join(CONSOLE_ROOT, "workflows", "agent-console-step.ts");
  const workflowDir = path.join(isoDir, "workflows");
  fs.mkdirSync(workflowDir, { recursive: true });
  fs.copyFileSync(workflowSrc, path.join(workflowDir, "agent-console-step.ts"));

  const env = { ...process.env, T3CODE_HOME: isoDir };
  for (const name of Object.keys(env)) {
    if (/^T3(?:_ACP|CODE)?_MCP_/i.test(name)) delete env[name];
  }
  const [exe, prefix, extraEnv] = resolveT3Launcher(env);
  if (extraEnv) Object.assign(env, extraEnv);
  const child = spawn(
    exe,
    [...prefix, "serve", "--host", "127.0.0.1", "--no-browser", "--port", String(port)],
    { cwd: projectDir, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let logs = "";
  child.stdout.setEncoding("utf8").on("data", (s) => { logs += s; });
  child.stderr.setEncoding("utf8").on("data", (s) => { logs += s; });

  const runtimeFile = path.join(userdata, "server-runtime.json");
  await waitFor(
    () => {
      if (child.exitCode !== null) {
        throw new Error(`isolated t3 serve exited early (${child.exitCode}): ${logs.slice(-600)}`);
      }
      return fs.existsSync(runtimeFile) ? JSON.parse(fs.readFileSync(runtimeFile, "utf8")) : null;
    },
    { timeout: 45000, interval: 300, label: "isolated t3 serve ready" },
  );
  const cli = createCli(env, { baseDir: isoDir, timeoutMs: 60000 });
  return { child, cli, env, logs: () => logs };
}

function createApi(port) {
  return async function api(route, { method = "GET", body } = {}) {
    const res = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { status: res.status, ok: res.ok, data };
  };
}

async function runTransportSmoke({ transport, isoDir, projectDir, cli, provider, model, report }) {
  const workspace = path.join(isoDir, `ws-${transport}`);
  const dataDir = path.join(isoDir, `data-${transport}`);
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const bossStart = await cli(
    [
      "thread",
      "start",
      projectDir,
      "-",
      "--title",
      `Smoke Boss (${transport})`,
      ...(provider && model ? ["--provider", provider, "--model", model] : []),
    ],
    "Reply with exact text: BOSS_READY",
  );
  const bossThreadId = bossStart.threadId;
  await waitFor(
    async () => {
      const shown = await cli(["thread", "show", bossThreadId, "--messages", "5"]);
      if (shown?.thread?.status === "failed") {
        throw new Error(`boss thread failed: ${shown.error || "unknown"}`);
      }
      return !shown?.thread?.activeRunId && shown?.thread?.status === "completed" ? shown : null;
    },
    { timeout: TIMEOUT_MS, interval: 1000, label: `boss thread ready (${transport})` },
  );

  const app = createConsoleServer({
    dataDir,
    env: {
      ...process.env,
      T3_ACP_MCP_ENDPOINT: "",
      T3_ACP_MCP_AUTHORIZATION: "",
      T3_MCP_TOKEN: "",
      AGENT_FLOW_WORKSPACE: workspace,
      AGENT_CONSOLE_MODE: "t3",
      AGENT_CONSOLE_T3_TRANSPORT: transport,
      AGENT_CONSOLE_T3_BASE_DIR: isoDir,
      AGENT_CONSOLE_T3_PROVIDER: provider,
      AGENT_CONSOLE_T3_MODEL: model,
      AGENT_CONSOLE_BOSS_THREAD_ID: bossThreadId,
      AGENT_CONSOLE_STEP_TIMEOUT_MS: String(TIMEOUT_MS),
    },
  });
  const addr = await app.listen(0, "127.0.0.1");
  const api = createApi(addr.port);
  try {
    await api("workspace/bootstrap", { method: "POST", body: {} });
    fs.writeFileSync(path.join(workspace, ".agents", "roles", "smoke-worker.md"), ROLE_MD, "utf8");

    const conn = await api("t3/test", { method: "POST" });
    if (!conn.ok) throw new Error(`t3/test (${transport}) failed: ${JSON.stringify(conn.data)}`);

    const taskId = `live-${transport}-single`;
    const relOut = `.agent-flow/${taskId}/handoffs/out.md`;
    const created = await api("tasks", {
      method: "POST",
      body: {
        taskId,
        request: `隔离验证 ${transport} 通道`,
        autoRun: true,
        maxRetries: 0,
        plan: {
          employees: { "smoke-worker": { name: "CLI冒烟员工", role_file: ".agents/roles/smoke-worker.md" } },
          steps: [
            {
              id: "step1",
              title: "写入验证产物",
              employee: "smoke-worker",
              depends_on: [],
              instructions: `写入文件 ${relOut}，内容为 live-${transport}-ok，然后以 PASS 四行协议回复，SUMMARY 包含 live-${transport}-ok。`,
              inputs: [],
              outputs: [relOut],
              acceptance: ["file exists"],
              max_retries: 0,
            },
          ],
        },
      },
    });
    if (created.status !== 201) throw new Error(`create task failed: ${JSON.stringify(created.data)}`);

    const done = await waitFor(
      async () => {
        const res = await api(`tasks/${taskId}`);
        if (!res.ok) return null;
        return !res.data.running && ["DONE", "BLOCKED"].includes(res.data.task.status) ? res.data : null;
      },
      { timeout: TIMEOUT_MS, interval: 1000, label: `${taskId} terminal` },
    );
    if (done.task.status !== "DONE") {
      throw new Error(`${taskId} ended ${done.task.status}: ${done.task.last_error || ""}`);
    }
    const dispatch = readDispatch(path.join(workspace, ".agent-flow", taskId), "step1");
    const empRes = await api("employees");
    const emp = (empRes.data.employees || []).find((e) => e.employee_id === "smoke-worker");
    const empShow = await cli(["thread", "show", emp.threadId, "--messages", "5"]);
    if (empShow?.thread?.parentThreadId !== null) {
      throw new Error(`expected top-level thread (parentThreadId=null), got ${empShow?.thread?.parentThreadId}`);
    }

    const notifyFile = path.join(workspace, ".agent-flow", taskId, "boss-notified.json");
    if (!fs.existsSync(notifyFile)) throw new Error("boss-notified.json missing");
    const notify = JSON.parse(fs.readFileSync(notifyFile, "utf8"));

    report.cases.push({
      transport,
      case: "single-top-level-and-boss-notify",
      status: "PASS",
      threadId: emp.threadId,
      parentThreadId: empShow.thread.parentThreadId,
      runId: dispatch.run_id || null,
      workflowRunId: dispatch.workflow_run_id || null,
      bossNotified: notify.event,
    });
  } finally {
    await app.close().catch(() => {});
  }
}

async function main() {
  if (!ENABLED) {
    console.log(JSON.stringify({
      skipped: true,
      reason: "设置 AGENT_CONSOLE_LIVE_T3_CLI=1（以及 AGENT_CONSOLE_T3_PROVIDER / AGENT_CONSOLE_T3_MODEL）后运行隔离实机冒烟",
    }, null, 2));
    return 0;
  }
  const provider = String(process.env.AGENT_CONSOLE_T3_PROVIDER || "").trim();
  const model = String(process.env.AGENT_CONSOLE_T3_MODEL || "").trim();
  const transports = String(process.env.AGENT_CONSOLE_CLI_SMOKE_TRANSPORTS || "cli,workflow")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s === "cli" || s === "workflow");

  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-cli-smoke-"));
  const projectDir = path.join(isoDir, "project");
  const port = await pickFreePort();
  const report = { ok: false, live: true, startedAt: new Date().toISOString(), provider, model, cases: [] };
  let iso = null;
  try {
    iso = await startIsolatedT3Server({ isoDir, projectDir, port });
    const [exe, prefix, extraEnv] = resolveT3Launcher(iso.env);
    await new Promise((resolve, reject) => {
      const addEnv = extraEnv ? { ...iso.env, ...extraEnv } : iso.env;
      const p = spawn(exe, [...prefix, "project", "add", projectDir, "--title", "CLI Smoke"], {
        env: addEnv,
        windowsHide: true,
        stdio: "ignore",
      });
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`t3 project add exited ${code}`))));
    });
    for (const transport of transports) {
      await runTransportSmoke({ transport, isoDir, projectDir, cli: iso.cli, provider, model, report });
    }
    report.ok = report.cases.every((c) => c.status === "PASS");
  } catch (error) {
    report.ok = false;
    report.error = error.message;
  } finally {
    if (iso?.child) {
      try { iso.child.kill(); } catch {}
      await sleep(1000);
    }
    report.finishedAt = new Date().toISOString();
    if (!KEEP) {
      try { fs.rmSync(isoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
      catch (err) { report.cleanupWarning = err.message; }
    } else {
      report.isoDir = isoDir;
    }
    console.log(JSON.stringify(report, null, 2));
  }
  return report.ok ? 0 : 1;
}

main().then((code) => { process.exitCode = code; });
