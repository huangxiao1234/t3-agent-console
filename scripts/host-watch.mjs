#!/usr/bin/env node
/**
 * Host-watch: keep the current T3 Code thread turn alive while a console task runs.
 *
 * In T3 Code, the console server's MCP token belongs to the thread that launched
 * it; when that parent thread's run ends, mutating MCP calls fail with
 * parent_not_active. Running this script in the foreground inside that T3 thread
 * keeps the parent run active (and can auto-start the console server with the
 * inherited MCP environment) until the watched task reaches a terminal state.
 *
 * Even if the parent turn still ends, the console Runner now auto-pauses and
 * retries on parent_not_active, so the task resumes when the parent is active again.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CONSOLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function usage() {
  console.log(`用法:
  node scripts/host-watch.mjs --task <taskId[,taskId...]> [options]
  node scripts/host-watch.mjs --all-running [options]

选项:
  --workspace <dir>      工作区目录（默认 env AGENT_FLOW_WORKSPACE 或当前目录）
  --port <port>          控制台端口（默认 env PORT 或 4173）
  --host <host>          控制台 host（默认 127.0.0.1）
  --task <ids>           监听指定任务（逗号分隔；任务尚未创建时会等待出现）
  --all-running          监听当前所有 RUNNING 任务，直到没有 RUNNING 任务
  --poll-ms <ms>         轮询间隔（默认 2000）
  --heartbeat-ms <ms>    心跳输出间隔（默认 15000）
  --max-minutes <n>      最长托管分钟数，0=不限（默认 0）
  --no-start-server      不自动启动 server.mjs（要求控制台已在运行）
  --help                 显示帮助

说明:
  - 在 T3 Code 线程中前台运行本脚本可保持该线程 run 活跃，避免长任务期间
    MCP 调用出现 parent_not_active；默认若健康检查失败会用继承的环境变量自动
    启动 console server（后台 detached）。
  - 退出码：0=全部任务 DONE 或已无 RUNNING 任务；2=任务 BLOCKED/WAITING_APPROVAL；
    124=达到 --max-minutes 超时。`);
}

function parseArgs(argv) {
  const opts = {
    workspace: process.env.AGENT_FLOW_WORKSPACE || process.cwd(),
    port: Number(process.env.PORT || 4173),
    host: "127.0.0.1",
    tasks: [],
    allRunning: false,
    pollMs: 2000,
    heartbeatMs: 15000,
    maxMinutes: 0,
    startServer: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--task") opts.tasks.push(...String(next() || "").split(",").map((s) => s.trim()).filter(Boolean));
    else if (arg === "--all-running") opts.allRunning = true;
    else if (arg === "--workspace") opts.workspace = path.resolve(next() || "");
    else if (arg === "--port") opts.port = Number(next());
    else if (arg === "--host") opts.host = String(next() || "127.0.0.1");
    else if (arg === "--poll-ms") opts.pollMs = Math.max(100, Number(next()) || 2000);
    else if (arg === "--heartbeat-ms") opts.heartbeatMs = Math.max(1000, Number(next()) || 15000);
    else if (arg === "--max-minutes") opts.maxMinutes = Math.max(0, Number(next()) || 0);
    else if (arg === "--no-start-server") opts.startServer = false;
    else throw new Error(`未知参数: ${arg}`);
  }
  if (!opts.help && !opts.allRunning && !opts.tasks.length) {
    opts.tasks = [];
    opts.allRunning = true;
  }
  return opts;
}

async function fetchJson(url, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      const error = new Error(`HTTP ${res.status}`);
      error.status = res.status;
      throw error;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function ensureServer(opts) {
  const base = `http://${opts.host}:${opts.port}`;
  try {
    const health = await fetchJson(`${base}/api/health`, 1500);
    if (health?.ok) return { base, started: false };
  } catch {
    // not running
  }
  if (!opts.startServer) throw new Error(`控制台未运行（${base}）且指定了 --no-start-server`);
  const logPath = path.join(opts.workspace, ".agent-flow", "host-watch-server.log");
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, "a");
  const child = spawn(process.execPath, [path.join(CONSOLE_ROOT, "server.mjs")], {
    cwd: CONSOLE_ROOT,
    env: {
      ...process.env,
      PORT: String(opts.port),
      AGENT_FLOW_WORKSPACE: opts.workspace,
    },
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(250);
    try {
      const health = await fetchJson(`${base}/api/health`, 1500);
      if (health?.ok) {
        console.log(`[host-watch] 已启动控制台 server（pid=${child.pid}）: ${base}；日志: ${logPath}`);
        return { base, started: true, pid: child.pid };
      }
    } catch {
      // wait
    }
  }
  throw new Error(`启动控制台 server 超时；请查看日志: ${logPath}`);
}

function formatTask(t) {
  const steps = t.counts || {};
  return `${t.task_id || t.id}: ${t.status} ${t.progress ?? 0}% (PASS ${steps.pass ?? "?"}/${steps.total ?? "?"}${steps.running ? `, RUNNING ${steps.running}` : ""}${steps.blocked ? `, BLOCKED ${steps.blocked}` : ""})`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return 0;
  }
  const { base } = await ensureServer(opts);
  const health = await fetchJson(`${base}/api/health`, 3000);
  const serverWorkspace = health?.config?.workspaceRoot;
  if (serverWorkspace && path.resolve(serverWorkspace) !== path.resolve(opts.workspace)) {
    throw new Error(
      `工作区不匹配：控制台 server 当前工作区=${serverWorkspace}，--workspace=${opts.workspace}；请使用匹配的工作区或重启 server`,
    );
  }
  console.log(`[host-watch] 开始托管（${base}），保持当前 T3 线程上下文活跃；workspace=${opts.workspace}`);
  const startedAt = Date.now();
  const maxMs = opts.maxMinutes > 0 ? opts.maxMinutes * 60 * 1000 : 0;
  const lastPrinted = new Map();
  let lastHeartbeat = Date.now();
  let lastSummary = "";

  for (;;) {
    if (maxMs > 0 && Date.now() - startedAt >= maxMs) {
      console.log(`[host-watch] 达到最大托管时间 ${opts.maxMinutes} 分钟（退出码 124）`);
      return 124;
    }
    let entries = [];
    if (opts.tasks.length) {
      for (const taskId of opts.tasks) {
        try {
          const d = await fetchJson(`${base}/api/tasks/${encodeURIComponent(taskId)}`);
          entries.push({ id: taskId, task: d.task, parentWait: d.parent_wait, running: d.running, found: true });
        } catch (error) {
          entries.push({
            id: taskId,
            found: false,
            notFound: error.status === 404,
            error: error.message,
          });
        }
      }
    } else {
      const d = await fetchJson(`${base}/api/tasks`);
      entries = (d.tasks || []).map((t) => ({
        id: t.task_id || t.id,
        task: t,
        running: true,
        found: true,
      }));
    }

    const runningEntries = entries.filter((e) => {
      if (!e.found) return opts.tasks.length > 0;
      const s = e.task?.status;
      return s === "RUNNING" || s === "INIT";
    });
    const terminalNonDone = entries.filter((e) => e.found && e.task && !["RUNNING", "INIT", "DONE"].includes(e.task.status));

    for (const e of entries) {
      const key = e.found ? `${e.task?.status}|${e.task?.progress}|${JSON.stringify(e.task?.counts || {})}` : "missing";
      if (lastPrinted.get(e.id) !== key || Date.now() - lastHeartbeat >= opts.heartbeatMs) {
        lastPrinted.set(e.id, key);
        if (e.found) {
          let line = `[host-watch ${new Date().toISOString().slice(11, 19)}] ${formatTask(e.task)}${e.parentWait ? ` | 等待父线程恢复（stage=${e.parentWait.stage}, attempts=${e.parentWait.attempts}）` : ""}`;
          console.log(line);
        } else if (opts.tasks.length) {
          console.log(
            `[host-watch ${new Date().toISOString().slice(11, 19)}] ${e.id}: ${
              e.notFound ? "任务不存在（404），等待创建..." : `连接/读取失败：${e.error}`
            }`,
          );
        }
      }
    }
    if (Date.now() - lastHeartbeat >= opts.heartbeatMs) lastHeartbeat = Date.now();

    if (!runningEntries.length) {
      if (opts.tasks.length) {
        const allFound = entries.every((e) => e.found);
        if (allFound) {
          const lines = entries.map((e) => formatTask(e.task));
          lastSummary = lines.join("; ");
          console.log(`[host-watch] 监听任务已完成/终止: ${lastSummary}`);
          return terminalNonDone.length ? 2 : 0;
        }
      } else {
        console.log(`[host-watch] 当前没有 RUNNING 任务，退出`);
        return 0;
      }
    }
    await sleep(opts.pollMs);
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`[host-watch] ERROR: ${error.message}`);
    process.exit(1);
  });
