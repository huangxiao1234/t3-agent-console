#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  formatEmployeeMemoryForPrompt,
  readEmployeeMemory,
  recordEmployeeExperience,
  refreshEmployeeMemoryFromKnowledge,
  seedEmployeeMemoryFromKnowledge,
} from "../lib/employee-memory.mjs";
import { loadKnowledgeEntries, searchKnowledge } from "../lib/knowledge-context.mjs";

let ROOT = process.cwd();

export function resolveWorkspaceRoot(flags = {}, env = process.env, cwd = process.cwd()) {
  const cli = typeof flags.workspace === "string" && flags.workspace.trim() ? flags.workspace.trim() : "";
  const chosen = cli || env.AGENT_FLOW_WORKSPACE || env.AGENT_CONSOLE_WORKSPACE || cwd;
  return path.resolve(chosen);
}

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i += 1;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function cmdList() {
  const dir = path.join(ROOT, ".agents", "employees");
  if (!fs.existsSync(dir)) {
    console.log("尚无员工经验包（首次任务收尾后自动创建）");
    return;
  }
  const names = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((ent) => ent.isDirectory() && !ent.name.startsWith("."))
    .map((ent) => ent.name)
    .sort();
  for (const name of names) {
    let tasks = 0;
    let chars = 0;
    for (const file of ["playbook.md", "memory.md", "task-index.md"]) {
      const abs = path.join(dir, name, file);
      if (fs.existsSync(abs)) {
        const text = fs.readFileSync(abs, "utf8");
        chars += text.length;
        if (file === "task-index.md") {
          tasks = text.split(/\r?\n/).filter((l) => l.startsWith("- ")).length;
        }
      }
    }
    console.log(`${name}\ttasks=${tasks}\tchars=${chars}`);
  }
}

function cmdShow(employeeId) {
  if (!employeeId) throw new Error("show 需要 employee_id");
  const m = readEmployeeMemory(ROOT, employeeId, {
    maxPlaybookChars: 20000,
    maxMemoryChars: 20000,
    maxTaskIndexChars: 20000,
  });
  if (!m.exists) throw new Error(`未找到员工经验包: ${employeeId}`);
  console.log(`# 员工经验包：${employeeId}\n目录：${m.dir}\n`);
  if (m.playbook) console.log(`## Playbook\n${m.playbook}\n`);
  if (m.memory) console.log(`## Memory\n${m.memory}\n`);
  if (m.taskIndex) console.log(`## Task Index\n${m.taskIndex}\n`);
}

function cmdSearch(employeeId, query) {
  if (!employeeId || !query) throw new Error("search 需要 employee_id 和关键词");
  const m = readEmployeeMemory(ROOT, employeeId, {
    maxPlaybookChars: 20000,
    maxMemoryChars: 20000,
    maxTaskIndexChars: 20000,
  });
  const q = query.toLowerCase();
  const blocks = [];
  for (const [label, text] of [
    ["playbook", m.playbook],
    ["memory", m.memory],
    ["task-index", m.taskIndex],
  ]) {
    for (const section of String(text || "").split(/\n(?=#{2,3}\s|-\s)/)) {
      if (section.toLowerCase().includes(q)) blocks.push(`[${label}] ${section.trim()}`);
    }
  }
  if (!blocks.length) console.log(`未找到包含 "${query}" 的内容`);
  else console.log(blocks.join("\n\n"));
}

function cmdAdd(flags) {
  const result = recordEmployeeExperience(ROOT, flags.employee, {
    task_id: flags.task || flags.task_id || "",
    step_id: flags.step || flags.step_id || "",
    title: flags.title || flags.task || "manual",
    summary: flags.summary || "",
    facts: flags.facts || "",
    methods: flags.methods || "",
    pitfalls: flags.pitfalls || "",
    reusable_artifacts: flags["reusable-artifacts"] || flags.artifacts || "",
    source_file: flags["source-file"] || flags.source || "",
    artifacts: flags.artifacts && !flags["reusable-artifacts"] ? String(flags.artifacts).split(/[；,]/).filter(Boolean) : [],
    result: flags.result || "PASS",
    inbox_file: flags.inbox || "",
  });
  console.log(`已更新员工经验包: ${result.employee_id}`);
  console.log(`- dir: ${result.dir}`);
  console.log(`- duplicate: ${result.duplicate}`);
  console.log(`- inbox_ingested: ${result.inbox_ingested}`);
}

function cmdSeed(flags) {
  const seeded = seedEmployeeMemoryFromKnowledge(ROOT, { force: Boolean(flags.force) });
  if (!seeded.length) {
    console.log("知识库中没有带 employee 字段的条目可种子化");
    return;
  }
  for (const item of seeded) {
    console.log(`${item.skipped ? "跳过（已存在）" : "已种子化"} ${item.employee_id}（${item.entries} 条） -> ${item.dir}`);
  }
}

function cmdRefresh(flags) {
  const report = refreshEmployeeMemoryFromKnowledge(ROOT, { dryRun: Boolean(flags["dry-run"] || flags.dryRun) });
  if (!report.length) {
    console.log("没有可刷新的员工经验包");
    return;
  }
  for (const item of report) {
    console.log(
      `${item.employee_id}: removed_blocks=${item.removed_blocks} active_entries=${item.active_entries} removed_index=${item.removed_index_lines} added_index=${item.added_index_lines} changed=${item.changed}${item.dry_run ? " (dry-run)" : ""}`,
    );
  }
}

function cmdKnowledge(flags) {
  const query = flags.q || flags.query || "";
  if (!query) {
    const entries = loadKnowledgeEntries(ROOT);
    console.log(`共享知识库条目: ${entries.length}`);
    return;
  }
  const res = searchKnowledge(ROOT, query, { limit: Number(flags.limit || 3) });
  console.log(res.text || "(无匹配)");
}

function cmdPreview(employeeId) {
  if (!employeeId) throw new Error("preview 需要 employee_id");
  const text = formatEmployeeMemoryForPrompt(ROOT, employeeId);
  console.log(text || "(该员工暂无经验包)");
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positionals } = parseArgs(rest);
  ROOT = resolveWorkspaceRoot(flags);
  if (command === "list") return cmdList();
  if (command === "show") return cmdShow(positionals[0]);
  if (command === "search") return cmdSearch(positionals[0], positionals.slice(1).join(" "));
  if (command === "add") return cmdAdd(flags);
  if (command === "seed") return cmdSeed(flags);
  if (command === "refresh") return cmdRefresh(flags);
  if (command === "knowledge") return cmdKnowledge(flags);
  if (command === "preview") return cmdPreview(positionals[0]);
  console.log(`用法:
  node scripts/employee-memory.mjs list
  node scripts/employee-memory.mjs show <employee_id>
  node scripts/employee-memory.mjs search <employee_id> <关键词>
  node scripts/employee-memory.mjs preview <employee_id>
  node scripts/employee-memory.mjs add --employee <id> --task <task_id> --step <step_id> --title "<标题>" --summary "<摘要>" [--facts "..."] [--methods "..."] [--pitfalls "..."] [--source-file <path>] [--inbox <file>]
  node scripts/employee-memory.mjs seed [--force]
  node scripts/employee-memory.mjs refresh [--dry-run]
  node scripts/employee-memory.mjs knowledge [--q "<关键词>"] [--limit 3]

工作区优先级: --workspace <dir> > AGENT_FLOW_WORKSPACE > AGENT_CONSOLE_WORKSPACE > 当前目录`);
}

try {
  main();
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
}
