#!/usr/bin/env node
/**
 * Fire-and-return task dispatch CLI for boss threads.
 *
 *   node scripts/dispatch.mjs submit --plan <plan.json> --request "<desc>" [--task-id <id>] [--max-retries <n>] [--no-auto-run] [--host <h>] [--port <p>] [--json]
 *   node scripts/dispatch.mjs status --task <taskId> [--host <h>] [--port <p>] [--json]
 *   node scripts/dispatch.mjs list [--host <h>] [--port <p>] [--json]
 *   node scripts/dispatch.mjs approve --task <taskId> --decision approved|rejected [--note "<text>"] [--host <h>] [--port <p>] [--json]
 */
import fs from "node:fs";
import path from "node:path";

function usage() {
  console.log(`用法:
  node scripts/dispatch.mjs submit --plan <plan.json> --request "<需求>" [--task-id <id>] [--max-retries <n>] [--no-auto-run] [--url <base>] [--host <h>] [--port <p>] [--json]
  node scripts/dispatch.mjs status --task <taskId> [--url <base>] [--host <h>] [--port <p>] [--json]
  node scripts/dispatch.mjs list [--url <base>] [--host <h>] [--port <p>] [--json]
  node scripts/dispatch.mjs approve --task <taskId> --decision approved|rejected [--note "<备注>"] [--url <base>] [--host <h>] [--port <p>] [--json]

说明:
  - 面向老板线程的非阻塞派活入口：提交后立即返回 taskId 与状态，不在前台阻塞等待。
  - 搭配 AGENT_CONSOLE_T3_TRANSPORT=cli|workflow 与 AGENT_CONSOLE_BOSS_THREAD_ID，
    任务完成/审批/阻塞时控制台会自动通知老板线程。`);
}

function parseArgs(argv) {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "";
  const start = command ? 1 : 0;
  const opts = {
    command,
    url: process.env.AGENT_CONSOLE_URL || "",
    host: process.env.HOST || "127.0.0.1",
    port: Number(process.env.PORT || 4173),
    plan: "",
    request: "",
    taskId: "",
    maxRetries: undefined,
    autoRun: true,
    decision: "",
    note: "",
    json: false,
    help: false,
  };
  for (let i = start; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--url") opts.url = String(next() || "").trim();
    else if (arg === "--host") opts.host = String(next() || "127.0.0.1").trim();
    else if (arg === "--port") opts.port = Number(next());
    else if (arg === "--plan") opts.plan = path.resolve(String(next() || ""));
    else if (arg === "--request") opts.request = String(next() || "");
    else if (arg === "--task" || arg === "--task-id") opts.taskId = String(next() || "").trim();
    else if (arg === "--max-retries") opts.maxRetries = Number(next());
    else if (arg === "--no-auto-run") opts.autoRun = false;
    else if (arg === "--decision") opts.decision = String(next() || "").trim();
    else if (arg === "--note") opts.note = String(next() || "");
    else if (arg === "--json") opts.json = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

function baseUrl(opts) {
  if (opts.url) return opts.url.replace(/\/+$/, "");
  return `http://${opts.host}:${opts.port}`;
}

async function api(base, route, { method = "GET", body } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return data;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.command) {
    usage();
    return opts.help ? 0 : 1;
  }
  const base = baseUrl(opts);

  if (opts.command === "submit") {
    if (!opts.plan) throw new Error("submit 必须提供 --plan <plan.json>");
    if (!opts.request.trim()) throw new Error("submit 必须提供 --request \"<需求>\"");
    const plan = JSON.parse(fs.readFileSync(opts.plan, "utf8"));
    const body = {
      request: opts.request,
      plan,
      autoRun: opts.autoRun,
    };
    if (opts.taskId) body.taskId = opts.taskId;
    if (opts.maxRetries !== undefined) body.maxRetries = opts.maxRetries;
    const data = await api(base, "/api/tasks", { method: "POST", body });
    const summary = {
      taskId: data.task?.id || data.task?.task_id || opts.taskId,
      accepted: true,
      autoRunStarted: Boolean(data.autoRunStarted),
      status: data.task?.status || "INIT",
      employees: Object.keys(data.state?.plan_employees || plan.employees || {}),
      steps: (data.state?.steps || []).map((s) => s.id),
      warning: data.warning || null,
    };
    if (opts.json) console.log(JSON.stringify(summary, null, 2));
    else console.log(`已提交任务 ${summary.taskId}（status=${summary.status}, autoRunStarted=${summary.autoRunStarted}, employees=${summary.employees.join(",")}${summary.warning ? `, warning=${summary.warning}` : ""}）`);
    return 0;
  }

  if (opts.command === "status") {
    if (!opts.taskId) throw new Error("status 必须提供 --task <taskId>");
    const data = await api(base, `/api/tasks/${encodeURIComponent(opts.taskId)}?includeEvents=0`);
    if (opts.json) console.log(JSON.stringify({ task: data.task, running: data.running, parent_wait: data.parent_wait }, null, 2));
    else console.log(`${data.task.id}: ${data.task.status} ${data.task.progress}% (running=${data.running}, PASS ${data.task.counts?.pass ?? 0}/${data.task.counts?.total ?? 0})`);
    return 0;
  }

  if (opts.command === "list") {
    const data = await api(base, "/api/tasks");
    if (opts.json) console.log(JSON.stringify(data, null, 2));
    else if (!(data.tasks || []).length) console.log("暂无任务");
    else {
      for (const t of data.tasks) {
        console.log(`${t.id}\t${t.status}\t${t.progress}%\trunning=${t.running}`);
      }
    }
    return 0;
  }

  if (opts.command === "approve") {
    if (!opts.taskId) throw new Error("approve 必须提供 --task <taskId>");
    if (opts.decision !== "approved" && opts.decision !== "rejected") {
      throw new Error("--decision 必须是 approved 或 rejected");
    }
    const data = await api(base, `/api/tasks/${encodeURIComponent(opts.taskId)}/approve`, {
      method: "POST",
      body: { decision: opts.decision, note: opts.note },
    });
    if (opts.json) console.log(JSON.stringify(data, null, 2));
    else console.log(`任务 ${opts.taskId} 审批已处理：${opts.decision}（status=${data.task?.status}, resumed=${data.resumed}）`);
    return 0;
  }

  throw new Error(`未知子命令: ${opts.command}`);
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  });
