#!/usr/bin/env node
/**
 * Manage long-lived employee bindings in `.agent-flow/employees.json`.
 *
 *   node scripts/employee.mjs list [--workspace <dir>] [--json]
 *   node scripts/employee.mjs bind --id <employeeId> --thread <threadId> [--role <name>] [--role-file <path>] [--link <url>] [--knowledge-mode auto|none|shared|scoped] [--knowledge-dirs d1,d2] [--force] [--workspace <dir>] [--json]
 *   node scripts/employee.mjs retire --id <employeeId> [--workspace <dir>] [--json]
  node scripts/employee.mjs stats [--id <employeeId>] [--workspace <dir>] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { createEmployeeRegistry } from "../lib/employee-registry.mjs";
import { readJson, registryPathOf } from "../lib/workspace.mjs";

function usage() {
  console.log(`用法:
  node scripts/employee.mjs list [--workspace <dir>] [--json]
  node scripts/employee.mjs bind --id <employeeId> --thread <threadId> [--environment <envId>] [--role <name>] [--role-file <path>] [--link <url>] [--knowledge-mode auto|none|shared|scoped] [--knowledge-dirs d1,d2] [--force] [--workspace <dir>] [--json]
  node scripts/employee.mjs rotate --id <employeeId> [--reason <text>] [--workspace <dir>] [--json]
  node scripts/employee.mjs retire --id <employeeId> [--workspace <dir>] [--json]
  node scripts/employee.mjs stats [--id <employeeId>] [--workspace <dir>] [--json]

说明:
  - 使用跨进程注册表锁安全修改 .agent-flow/employees.json；
  - 绑定已有活跃员工线程时默认拒绝覆盖，需显式添加 --force；
  - retire 将状态置为 retired，保留历史 threadId 便于审计。`);
}

function parseArgs(argv) {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "";
  const start = command ? 1 : 0;
  const opts = {
    command,
    workspace: process.env.AGENT_FLOW_WORKSPACE || process.env.AGENT_CONSOLE_WORKSPACE || process.cwd(),
    id: "",
    thread: "",
    role: "",
    roleFile: "",
    link: "",
    environmentId: undefined,
    reason: "manual",
    force: false,
    json: false,
    help: false,
  };
  for (let i = start; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--workspace") opts.workspace = path.resolve(String(next() || ""));
    else if (arg === "--id") opts.id = String(next() || "").trim();
    else if (arg === "--thread") opts.thread = String(next() || "").trim();
    else if (arg === "--role") opts.role = String(next() || "").trim();
    else if (arg === "--role-file") opts.roleFile = String(next() || "").trim();
    else if (arg === "--link") opts.link = String(next() || "").trim();
    else if (arg === "--environment") opts.environmentId = String(next() || "").trim();
    else if (arg === "--reason") opts.reason = String(next() || "").trim();
    else if (arg === "--knowledge-mode") opts.knowledgeMode = String(next() || "").trim();
    else if (arg === "--knowledge-dirs") {
      opts.knowledgeDirs = String(next() || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    else if (arg === "--force") opts.force = true;
    else if (arg === "--json") opts.json = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  opts.workspace = path.resolve(opts.workspace);
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.command) {
    usage();
    return opts.help ? 0 : 1;
  }
  const registry = createEmployeeRegistry();
  if (opts.command === "list") {
    const regPath = registryPathOf(opts.workspace);
    const data = fs.existsSync(regPath) ? readJson(regPath, "员工线程注册表") : { employees: {} };
    const employees = Object.entries(data.employees || {}).map(([id, raw]) => ({
      employee_id: id,
      role: raw?.role || id,
      role_file: raw?.role_file || "",
      status: raw?.status || "uninitialized",
      threadId: raw?.threadId || raw?.thread_id || null,
      link: raw?.link || null,
      environmentId: raw?.environmentId || "",
      knowledge_mode: raw?.knowledge_mode || "auto",
      knowledge_dirs: Array.isArray(raw?.knowledge_dirs) ? raw.knowledge_dirs : [],
      run_count: Number(raw?.run_count) || 0,
      archived_count: Array.isArray(raw?.archived_threads) ? raw.archived_threads.length : 0,
      last_task_id: raw?.last_task_id || null,
      last_used_at: raw?.last_used_at || null,
    }));
    if (opts.json) {
      console.log(JSON.stringify({ workspaceRoot: opts.workspace, employees }, null, 2));
    } else if (!employees.length) {
      console.log(`工作区 ${opts.workspace} 暂无员工记录`);
    } else {
      for (const e of employees) {
        const kb = e.knowledge_mode === "scoped" ? `scoped:${e.knowledge_dirs.join(",") || "-"}` : e.knowledge_mode;
        const env = e.environmentId ? `env=${e.environmentId}` : "local";
        console.log(`${e.employee_id}\t${e.status}\t${env}\truns=${e.run_count}\tkb=${kb}\t${e.threadId || "-"}\t${e.role}\t${e.role_file}`);
      }
    }
    return 0;
  }
  if (opts.command === "bind") {
    const employee = await registry.bindEmployeeThread(opts.workspace, opts.id, {
      threadId: opts.thread,
      role: opts.role,
      roleFile: opts.roleFile,
      link: opts.link || null,
      force: opts.force,
      knowledgeMode: opts.knowledgeMode,
      knowledgeDirs: opts.knowledgeDirs,
      environmentId: opts.environmentId,
    });
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, workspaceRoot: opts.workspace, employee }, null, 2));
    } else {
      console.log(`已绑定员工 ${employee.employee_id} -> ${employee.threadId}（${employee.role_file}）`);
    }
    return 0;
  }
  if (opts.command === "rotate") {
    const employee = await registry.rotateEmployee(opts.workspace, opts.id, { reason: opts.reason });
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, workspaceRoot: opts.workspace, employee }, null, 2));
    } else {
      console.log(`已轮转员工 ${employee.employee_id}（归档旧线程: ${employee.archived_thread_id || "none"}，下次派发将创建新线程）`);
    }
    return 0;
  }
  if (opts.command === "stats") {
    const empRoot = path.join(opts.workspace, ".agents", "employees");
    const ids = opts.id
      ? [opts.id]
      : fs.existsSync(empRoot)
        ? fs.readdirSync(empRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort()
        : [];
    const stats = [];
    for (const id of ids) {
      const logFile = path.join(empRoot, id, "log.jsonl");
      if (!fs.existsSync(logFile)) continue;
      const rows = fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
      const promptRows = rows.filter((r) => Number.isFinite(Number(r.prompt_chars)));
      const elapsedRows = rows.filter((r) => Number.isFinite(Number(r.elapsed_ms)));
      const totalPromptChars = promptRows.reduce((s, r) => s + Number(r.prompt_chars), 0);
      stats.push({
        employee_id: id,
        steps: rows.length,
        total_prompt_chars: totalPromptChars,
        avg_prompt_chars: promptRows.length ? Math.round(totalPromptChars / promptRows.length) : 0,
        avg_elapsed_ms: elapsedRows.length ? Math.round(elapsedRows.reduce((s, r) => s + Number(r.elapsed_ms), 0) / elapsedRows.length) : 0,
        compact_count: rows.filter((r) => r.compact).length,
        rotated_count: rows.filter((r) => r.rotated).length,
      });
    }
    if (opts.json) {
      console.log(JSON.stringify({ workspaceRoot: opts.workspace, stats }, null, 2));
    } else if (!stats.length) {
      console.log("暂无员工成本账本记录（log.jsonl）");
    } else {
      for (const s of stats) {
        console.log(`${s.employee_id}\tsteps=${s.steps}\tavg_prompt=${s.avg_prompt_chars}\ttotal_prompt=${s.total_prompt_chars}\tcompact=${s.compact_count}\trotated=${s.rotated_count}\tavg_ms=${s.avg_elapsed_ms}`);
      }
    }
    return 0;
  }
  if (opts.command === "retire") {
    const employee = await registry.retireEmployee(opts.workspace, opts.id);
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, workspaceRoot: opts.workspace, employee }, null, 2));
    } else {
      console.log(`已将员工 ${employee.employee_id} 置为 retired`);
    }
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
