#!/usr/bin/env node
/**
 * Read-only first-use preflight / plan injection preview CLI.
 *
 *   node scripts/preflight.mjs [--workspace <dir>] [--json]
 *   node scripts/preflight.mjs --plan <plan.json> [--request "<request>"] [--workspace <dir>] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { createConfigStore } from "../lib/config.mjs";
import { buildPreflightReport, previewPlanInjection } from "../lib/preflight.mjs";

function usage() {
  console.log(`用法:
  node scripts/preflight.mjs [--workspace <dir>] [--json]
  node scripts/preflight.mjs --plan <plan.json> [--request "<需求描述>"] [--workspace <dir>] [--json]

说明:
  - 只读检查：Python/Node、工作区可写性、角色、模板、注册表、知识库、连接模式与来源；
  - --plan 时额外输出每个步骤预计注入的知识来源、经验字符数与预计 prompt 字符数；
  - 不创建任务、不修改文件；--json 输出机器可读 JSON；检查失败退出码 1。`);
}

function parseArgs(argv) {
  const opts = { workspace: "", plan: "", request: "", json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--workspace") opts.workspace = path.resolve(String(next() || ""));
    else if (arg === "--plan") opts.plan = path.resolve(String(next() || ""));
    else if (arg === "--request") opts.request = String(next() || "");
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return 0;
  }
  const env = { ...process.env };
  if (opts.workspace) env.AGENT_FLOW_WORKSPACE = opts.workspace;
  const store = createConfigStore({ env });
  const config = store.load();
  const publicConfig = store.publicView(config);
  const report = buildPreflightReport({
    workspaceRoot: config.workspaceRoot,
    config,
    publicConfig,
    env,
  });
  if (opts.plan) {
    const plan = JSON.parse(fs.readFileSync(opts.plan, "utf8"));
    report.plan_preview = previewPlanInjection({
      mode: config.mode,
      workspaceRoot: config.workspaceRoot,
      request: opts.request,
      plan,
    });
  }
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const lines = [
      `preflight: ${report.ok ? "OK" : "FAILED"}`,
      `workspace: ${report.workspace.root} (writable=${report.workspace.writable}${report.workspace.error ? `, error=${report.workspace.error}` : ""})`,
      `node: ${report.node}; python: ${report.python.command} ${report.python.version || "(unavailable)"}`,
      `mode: ${report.mode}; connection: ${report.connection.configured ? report.connection.source : "not configured"} (${report.connection.endpoint})`,
      `roles: ${report.roles.count} (builtin ${report.roles.builtin.length}, custom ${report.roles.custom.length}; missing builtin: ${report.roles.missing_builtin.join(",") || "none"})`,
      `templates: ${report.templates.merged.join(", ")}`,
      `registry: ${report.registry.exists ? `${report.registry.count} employees` : "not initialized"}; knowledge: ${report.knowledge.entries} active entries`,
    ];
    if (report.plan_preview) {
      lines.push(`plan preview: ${report.plan_preview.totals.steps} steps, estimated prompt chars=${report.plan_preview.totals.estimated_prompt_chars}, knowledge=${report.plan_preview.totals.knowledge_chars}, memory=${report.plan_preview.totals.employee_memory_chars}`);
      for (const step of report.plan_preview.steps) {
        lines.push(
          `  - ${step.id} (${step.employee}): role_exists=${step.role_exists}, knowledge=[${step.knowledge_entries.map((e) => e.id).join(", ")}], knowledge_chars=${step.knowledge_chars}, memory_chars=${step.employee_memory_chars}, estimated=${step.estimated_prompt_chars}`,
        );
      }
    }
    console.log(lines.join("\n"));
  }
  return report.ok ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
