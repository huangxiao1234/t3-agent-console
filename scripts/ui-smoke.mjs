#!/usr/bin/env node
/**
 * Optional headless-browser UI smoke (no npm dependencies): starts a temporary
 * mock-mode console server, creates a mock task, loads pages in a local
 * Chrome/Chromium headless binary and asserts key rendered text.
 *
 *   node scripts/ui-smoke.mjs [--require-browser] [--json]
 *
 * Exits 0 with skipped=true when no browser binary is found unless
 * --require-browser is passed. No tracked files or external workspace are touched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createConsoleServer } from "../server.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const envBin = process.env.CHROME_BIN || process.env.CHROME_PATH;
  const candidates = [
    envBin,
    ...[process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
      .filter(Boolean).map((dir) => path.join(dir, "Google/Chrome/Application/chrome.exe")),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"]) {
    const res = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  }
  return null;
}

function dumpDom(browser, url, timeoutMs = 25000) {
  // Must spawn asynchronously: the temporary console server runs in this same
  // Node process, so a synchronous spawn would block the event loop and the
  // browser could never fetch the page/API.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "console-ui-profile-"));
  return new Promise((resolve, reject) => {
    const child = spawn(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        `--user-data-dir=${profile}`,
        "--virtual-time-budget=2500",
        "--dump-dom",
        url,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      fs.rmSync(profile, { recursive: true, force: true });
      reject(new Error(`browser timeout after ${timeoutMs}ms: ${stderr.slice(-300)}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.rmSync(profile, { recursive: true, force: true });
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.rmSync(profile, { recursive: true, force: true });
      if (code !== 0) reject(new Error(`browser exit ${code}: ${stderr.slice(-400)}`));
      else resolve(stdout);
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`用法: node scripts/ui-smoke.mjs [--require-browser] [--json]`);
    return 0;
  }
  const requireBrowser = args.includes("--require-browser");
  const asJson = args.includes("--json");
  const browser = findBrowser();
  if (!browser) {
    const result = { ok: true, skipped: true, reason: "未找到 Chrome/Chromium（可用 CHROME_BIN 指定）" };
    console.log(asJson ? JSON.stringify(result) : `[ui-smoke] 跳过：${result.reason}`);
    return requireBrowser ? 1 : 0;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "console-ui-smoke-"));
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
  const app = createConsoleServer({ dataDir, env, mockDelayMs: 10 });
  let address;
  try {
    address = await app.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${address.port}`;
    await fetch(`${base}/api/workspace/bootstrap`, { method: "POST" });
    const taskId = "ui-smoke-task";
    const plan = {
      employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
      steps: [
        {
          id: "s1",
          title: "浏览器冒烟步骤",
          employee: "analyst",
          depends_on: [],
          instructions: "mock UI smoke",
          outputs: [`.agent-flow/${taskId}/out/s1.md`],
          acceptance: ["ok"],
        },
      ],
    };
    const createRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId, request: "浏览器界面冒烟测试", plan, autoRun: true }),
    });
    if (!createRes.ok) throw new Error(`create task failed: HTTP ${createRes.status}`);
    const deadline = Date.now() + 15000;
    let status = "";
    while (Date.now() < deadline) {
      const detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      status = detail?.task?.status || "";
      if (["DONE", "BLOCKED", "WAITING_APPROVAL"].includes(status)) break;
      await sleep(80);
    }
    if (status !== "DONE") throw new Error(`mock task did not finish: ${status}`);

    const checks = [];
    const dashboardDom = await dumpDom(browser, `${base}/#/tasks`);
    checks.push({ page: "tasks", ok: /T3 Agent Console/.test(dashboardDom), hasTask: dashboardDom.includes(taskId), size: dashboardDom.length });
    const detailDom = await dumpDom(browser, `${base}/#/task/${taskId}`);
    checks.push({ page: "detail", ok: detailDom.includes('class="event-msg"') && detailDom.includes(taskId), size: detailDom.length });
    const newDom = await dumpDom(browser, `${base}/#/new`);
    checks.push({ page: "new", ok: /T3 Agent Console/.test(newDom), hasPreview: /预计注入/.test(newDom) && newDom.includes('data-step-field="output_policy"'), size: newDom.length });
    const ok = checks.every((c) => c.ok && (c.hasTask !== false) && (c.hasPreview !== false));
    const result = { ok, skipped: false, browser, taskId, checks };
    console.log(asJson ? JSON.stringify(result, null, 2) : `[ui-smoke] ${ok ? "PASS" : "FAIL"} browser=${browser} task=${taskId} checks=${JSON.stringify(checks)}`);
    if (!ok) {
      console.error("UI smoke check failed: expected text missing in rendered DOM");
      return 1;
    }
    return 0;
  } finally {
    if (address) await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`[ui-smoke] ERROR: ${error.message}`);
    process.exitCode = 1;
  });
