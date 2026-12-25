import fs from "node:fs";
import path from "node:path";
import { nowIso } from "./workspace.mjs";
import { loadKnowledgeEntries } from "./knowledge-context.mjs";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const INBOX_SECTION_KEYS = ["新事实", "事实", "新方法或命令", "新方法", "方法", "踩坑或反例", "踩坑", "反例", "可复用产物", "经验"];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function safeEmployeeId(employeeId) {
  const id = String(employeeId || "").trim();
  if (!SAFE_ID_RE.test(id)) {
    throw new Error(`非法 employee_id（仅允许字母/数字/._- 且以字母或数字开头）: ${employeeId}`);
  }
  return id;
}

export function safePathPart(value, label) {
  const text = String(value || "").trim();
  if (!SAFE_ID_RE.test(text)) throw new Error(`非法 ${label}: ${value}`);
  return text;
}

export function employeeMemoryDir(workspaceRoot, employeeId) {
  return path.join(workspaceRoot, ".agents", "employees", safeEmployeeId(employeeId));
}

export function employeeInboxPath(workspaceRoot, employeeId, taskId, stepId) {
  return path.join(
    employeeMemoryDir(workspaceRoot, employeeId),
    "inbox",
    `${safePathPart(taskId, "task_id")}--${safePathPart(stepId, "step_id")}.md`,
  );
}

export function employeeInboxRelativePath(employeeId, taskId, stepId) {
  return path.posix.join(
    ".agents",
    "employees",
    safeEmployeeId(employeeId),
    "inbox",
    `${safePathPart(taskId, "task_id")}--${safePathPart(stepId, "step_id")}.md`,
  );
}

function withMemoryLock(workspaceRoot, fn) {
  const root = path.join(path.resolve(workspaceRoot), ".agents", "employees");
  fs.mkdirSync(root, { recursive: true });
  const lockDir = path.join(root, ".memory.lock");
  for (let i = 0; i < 200; i += 1) {
    try {
      fs.mkdirSync(lockDir);
      try {
        return fn();
      } finally {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      sleepSync(25);
    }
  }
  throw new Error(`无法获取员工经验库锁（${lockDir}），请稍后重试`);
}

function readTail(file, maxChars) {
  if (!fs.existsSync(file)) return "";
  const text = fs.readFileSync(file, "utf8").trim();
  if (!text) return "";
  if (!maxChars || text.length <= maxChars) return text;
  const floor = Math.max(0, text.length - maxChars);
  const nextBreak = text.indexOf("\n", floor);
  const start = nextBreak >= 0 && nextBreak < text.length - 1 ? nextBreak + 1 : floor;
  return `…（较早内容已省略，完整内容见文件）\n${text.slice(start)}`;
}

function appendWithCap(file, header, content, maxChars = 24000) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, header, "utf8");
  const existing = fs.readFileSync(file, "utf8");
  const prefix = existing.endsWith("\n") || !existing ? "" : "\n\n";
  fs.writeFileSync(file, `${existing}${prefix}${content.trim()}\n`, "utf8");
  if (maxChars) {
    const updated = fs.readFileSync(file, "utf8");
    if (updated.length > maxChars) {
      const tail = readTail(file, maxChars);
      fs.writeFileSync(file, `${tail}\n`, "utf8");
    }
  }
}

function truncate(text, maxChars) {
  const s = String(text || "").trim();
  if (!maxChars || s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 1)}…`;
}

function stripMockSections(text) {
  if (!text) return "";
  const out = [];
  let skipping = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^##\s+/.test(line)) {
      skipping = line.includes("[mock]");
      if (skipping) continue;
    }
    if (skipping) continue;
    if (/^\s*-\s+\[mock\]/.test(line)) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

export function readEmployeeMemory(workspaceRoot, employeeId, options = {}) {
  const dir = employeeMemoryDir(workspaceRoot, employeeId);
  const maxPlaybookChars = options.maxPlaybookChars ?? 2600;
  const maxMemoryChars = options.maxMemoryChars ?? 2200;
  const maxTaskIndexChars = options.maxTaskIndexChars ?? 1200;
  let playbook = readTail(path.join(dir, "playbook.md"), maxPlaybookChars);
  let memory = readTail(path.join(dir, "memory.md"), maxMemoryChars);
  let taskIndex = readTail(path.join(dir, "task-index.md"), maxTaskIndexChars);
  if (options.excludeMock) {
    playbook = stripMockSections(playbook);
    memory = stripMockSections(memory);
    taskIndex = stripMockSections(taskIndex);
  }
  return {
    dir,
    exists: fs.existsSync(dir),
    playbook,
    memory,
    taskIndex,
    hasContent: Boolean(playbook || memory || taskIndex),
  };
}

export function formatEmployeeMemoryForPrompt(workspaceRoot, employeeId, options = {}) {
  const m = readEmployeeMemory(workspaceRoot, employeeId, options);
  if (!m.hasContent) return "";
  const parts = [
    `## 员工长期经验包（员工 ${employeeId}；框架自动注入，代表你过去做过的工作能力，不是完整对话历史）`,
    `> 这只是压缩后的能力资产；完整内容见工作区 \`.agents/employees/${employeeId}/{playbook,memory,task-index}.md\`。`,
  ];
  if (m.playbook) parts.push(`### Playbook（方法 / 工具 / 踩坑）\n${m.playbook}`);
  if (m.memory) parts.push(`### Memory（长期事实 / 决策）\n${m.memory}`);
  if (m.taskIndex) parts.push(`### 最近任务索引（需细节时按路径读取，勿整文件塞入上下文）\n${m.taskIndex}`);
  if (options.maxTotalChars) {
    const joined = parts.join("\n\n");
    if (joined.length > options.maxTotalChars) {
      return `${joined.slice(0, options.maxTotalChars - 1)}…`;
    }
  }
  return parts.join("\n\n");
}

export function formatTaskCheckpoint(state, step, options = {}) {
  const maxChars = options.maxChars ?? 2000;
  const steps = Array.isArray(state?.steps) ? state.steps : [];
  const lines = ["## 任务 Checkpoint（框架压缩后的任务状态，替代完整对话历史）"];
  lines.push(`- 任务请求: ${truncate(state?.request || "", 320)}`);
  const done = steps.filter((s) => s && s.id !== step?.id && s.status === "PASS");
  if (done.length) {
    lines.push(`- 已完成步骤（取最近 ${Math.min(done.length, 8)} 条）:`);
    for (const s of done.slice(-8)) {
      const artifacts = Array.isArray(s.artifacts) ? s.artifacts.slice(0, 3).join(", ") : "";
      lines.push(
        `  - ${s.id}（${s.employee || "-"}）: ${truncate(s.summary || "", 150)}${
          artifacts ? ` | 产物: ${artifacts}` : ""
        }`,
      );
    }
  }
  const current = step || {};
  lines.push(`- 当前步骤: ${current.id || "-"} — ${current.title || ""}`);
  if (Array.isArray(current.inputs) && current.inputs.length) {
    lines.push(`- 当前输入: ${current.inputs.join("；")}`);
  }
  if (Array.isArray(current.outputs) && current.outputs.length) {
    lines.push(`- 当前输出: ${current.outputs.join("；")}`);
  }
  lines.push("- 提示: 除非必要，不要读取全部历史报告；优先读取与当前步骤直接相关的产物/摘要。");
  return truncate(lines.join("\n"), maxChars);
}

function parseInboxSections(markdown) {
  const sections = { facts: [], methods: [], pitfalls: [], artifacts: [], other: [] };
  const text = String(markdown || "").trim();
  if (!text) return sections;
  const lines = text.split(/\r?\n/);
  let current = "other";
  let buffer = [];
  const flush = () => {
    const content = buffer.join("\n").trim();
    if (content && sections[current]) sections[current].push(content);
    buffer = [];
  };
  for (const line of lines) {
    const heading = line.match(/^#{1,4}\s*(.+?)\s*$/);
    if (heading) {
      const title = heading[1].replace(/[：:]/g, "").trim();
      if (!INBOX_SECTION_KEYS.some((key) => title.includes(key.replace(/或反例|或命令/g, "")))) {
        // unknown heading: treat as other section content
        flush();
        current = "other";
        buffer.push(line);
        continue;
      }
      flush();
      if (/事实/.test(title)) current = "facts";
      else if (/方法|命令/.test(title)) current = "methods";
      else if (/坑|反例/.test(title)) current = "pitfalls";
      else if (/产物/.test(title)) current = "artifacts";
      else current = "other";
    } else {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

export function recordEmployeeExperience(workspaceRoot, employeeId, payload = {}) {
  const id = safeEmployeeId(employeeId);
  const taskId = String(payload.task_id || payload.taskId || "").trim();
  const stepId = String(payload.step_id || payload.stepId || "").trim();
  const date = (payload.date || nowIso()).slice(0, 10);
  const title = String(payload.title || taskId || "untitled").trim();
  const summary = truncate(payload.summary || "", 600);
  const artifacts = Array.isArray(payload.artifacts) ? payload.artifacts.filter(Boolean) : [];
  const sourceFile = String(payload.source_file || payload.sourceFile || artifacts[0] || "").trim();
  const result = String(payload.result || "PASS").toUpperCase();
  const mockTag = payload.mock === true ? "[mock] " : "";

  return withMemoryLock(workspaceRoot, () => {
    const dir = employeeMemoryDir(workspaceRoot, id);
    fs.mkdirSync(path.join(dir, "inbox"), { recursive: true });
    const taskIndexFile = path.join(dir, "task-index.md");
    const memoryFile = path.join(dir, "memory.md");
    const playbookFile = path.join(dir, "playbook.md");

    const inboxFile = payload.inbox_file
      ? path.resolve(payload.inbox_file)
      : taskId && stepId
        ? employeeInboxPath(workspaceRoot, id, taskId, stepId)
        : "";
    let inboxText = "";
    let inboxIngested = false;
    if (inboxFile && fs.existsSync(inboxFile)) {
      inboxText = fs.readFileSync(inboxFile, "utf8").trim();
      if (inboxText) {
        inboxIngested = true;
        const processedDir = path.join(dir, "inbox", "processed");
        fs.mkdirSync(processedDir, { recursive: true });
        const processedPath = path.join(
          processedDir,
          `${path.basename(inboxFile, ".md")}--${Date.now()}.md`,
        );
        try {
          fs.renameSync(inboxFile, processedPath);
        } catch {
          // best effort; keep inbox file in place if rename fails
        }
      }
    }

    const indexLine = `- ${mockTag}${date} | ${taskId || "-"} / ${stepId || "-"} | ${title} | ${result} | ${truncate(
      summary,
      180,
    )} | ${sourceFile || (artifacts[0] || "-")}`;
    const marker = taskId && stepId ? `| ${taskId} / ${stepId} |` : "";
    const existingIndex = fs.existsSync(taskIndexFile) ? fs.readFileSync(taskIndexFile, "utf8") : "";
    const duplicate = Boolean(marker && existingIndex.includes(marker));
    if (!duplicate) {
      appendWithCap(taskIndexFile, "# 员工任务索引\n\n", indexLine, 12000);
    }

    const sections = parseInboxSections(inboxText);
    const explicitFacts = payload.facts ? String(payload.facts).trim() : "";
    const explicitMethods = payload.methods ? String(payload.methods).trim() : "";
    const explicitPitfalls = payload.pitfalls ? String(payload.pitfalls).trim() : "";
    const explicitArtifacts = payload.reusable_artifacts || payload.reusableArtifacts || "";

    const memoryParts = [];
    memoryParts.push(`## ${mockTag}${date} ${taskId || "-"} / ${stepId || "-"} — ${title}`);
    if (summary) memoryParts.push(`- 结论: ${summary}`);
    if (artifacts.length) memoryParts.push(`- 产物: ${artifacts.slice(0, 6).join("；")}`);
    if (sourceFile) memoryParts.push(`- 来源产物: ${sourceFile}`);
    if (explicitFacts || sections.facts.length) {
      memoryParts.push(`- 新事实:\n${explicitFacts ? `  ${explicitFacts.replace(/\n/g, "\n  ")}` : ""}${
        sections.facts.length ? `  ${sections.facts.join("\n  ")}` : ""
      }`);
    }
    if (explicitArtifacts || sections.artifacts.length) {
      memoryParts.push(`- 可复用产物: ${explicitArtifacts || sections.artifacts.join("；")}`);
    }
    if (!duplicate) {
      appendWithCap(memoryFile, `# 员工记忆：${id}\n\n`, memoryParts.filter(Boolean).join("\n"), 24000);
    }

    const playbookParts = [];
    if (explicitMethods || sections.methods.length || explicitPitfalls || sections.pitfalls.length || sections.other.length) {
      playbookParts.push(`## ${mockTag}${date} ${taskId || "-"} / ${stepId || "-"} — ${title}`);
      if (explicitMethods) playbookParts.push(`### 方法/命令\n${explicitMethods}`);
      if (sections.methods.length) playbookParts.push(`### 方法/命令\n${sections.methods.join("\n\n")}`);
      if (explicitPitfalls) playbookParts.push(`### 踩坑/反例\n${explicitPitfalls}`);
      if (sections.pitfalls.length) playbookParts.push(`### 踩坑/反例\n${sections.pitfalls.join("\n\n")}`);
      if (sections.other.length) playbookParts.push(`### 补充经验\n${sections.other.join("\n\n")}`);
    }
    if (playbookParts.length) {
      appendWithCap(playbookFile, `# 员工 Playbook：${id}\n\n`, playbookParts.join("\n"), 24000);
    }

    const logFile = path.join(dir, "log.jsonl");
    if (!duplicate) {
      fs.appendFileSync(
        logFile,
        `${JSON.stringify({
          ts: nowIso(),
          task_id: taskId,
          step_id: stepId,
          title,
          result,
          summary: truncate(summary, 260),
          artifacts,
          prompt_chars: Number.isFinite(Number(payload.prompt_chars)) ? Number(payload.prompt_chars) : null,
          elapsed_ms: Number.isFinite(Number(payload.elapsed_ms)) ? Number(payload.elapsed_ms) : null,
          compact: Boolean(payload.compact),
          rotated: Boolean(payload.rotated),
          mock: Boolean(payload.mock),
        })}\n`,
        "utf8",
      );
    }

    return {
      employee_id: id,
      dir,
      files: {
        playbook: playbookFile,
        memory: memoryFile,
        task_index: taskIndexFile,
        log: logFile,
      },
      inbox_ingested: inboxIngested,
      duplicate,
    };
  });
}

/**
 * Seed per-employee playbook/memory/task-index from the shared knowledge base.
 * Idempotent by default: skips employees whose memory directory already exists.
 */
export function seedEmployeeMemoryFromKnowledge(workspaceRoot, options = {}) {
  const force = Boolean(options.force);
  const entries = loadKnowledgeEntries(workspaceRoot, options);
  const byEmployee = new Map();
  for (const entry of entries) {
    const employee = entry.employee;
    if (!employee || !SAFE_ID_RE.test(employee)) continue;
    if (!byEmployee.has(employee)) byEmployee.set(employee, []);
    byEmployee.get(employee).push(entry);
  }
  const seeded = [];
  for (const [employee, list] of byEmployee.entries()) {
    const dir = employeeMemoryDir(workspaceRoot, employee);
    if (fs.existsSync(dir) && !force) {
      seeded.push({ employee_id: employee, dir, skipped: true, entries: list.length });
      continue;
    }
    const ordered = [...list].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const taskIndexLines = ["# 员工任务索引", ""];
    const memoryLines = [
      `# 员工记忆：${employee}`,
      "",
      "> 由共享知识库历史条目种子化（仅摘要；完整证据见各条目 source_file）。",
      "",
    ];
    for (const entry of ordered) {
      const date = String(entry.created_at || "").slice(0, 10) || "-";
      taskIndexLines.push(
        `- ${date} | ${entry.task_id || "-"} / ${entry.step_id || "-"} | ${entry.title} | PASS | ${truncate(
          entry.summary,
          180,
        )} | ${entry.source_file || "-"}`,
      );
      memoryLines.push(`## ${date} ${entry.title}`);
      memoryLines.push(`- 条目: \`${entry.id}\``);
      memoryLines.push(`- 结论: ${truncate(entry.summary, 500)}`);
      if (entry.source_file) memoryLines.push(`- 来源产物: ${entry.source_file}`);
      if (entry.supersedes) memoryLines.push(`- 取代/修正: ${entry.supersedes}`);
      memoryLines.push("");
    }
    const playbookLines = [
      `# 员工 Playbook：${employee}`,
      "",
      "> 方法/工具/踩坑经验由任务收尾自动追加；也可在控制台所在项目运行 `node scripts/employee-memory.mjs add ...` 手动补充。",
      "",
    ];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task-index.md"), `${taskIndexLines.join("\n")}\n`, "utf8");
    fs.writeFileSync(path.join(dir, "memory.md"), `${memoryLines.join("\n")}\n`, "utf8");
    fs.writeFileSync(path.join(dir, "playbook.md"), `${playbookLines.join("\n")}\n`, "utf8");
    seeded.push({ employee_id: employee, dir, skipped: false, entries: list.length });
  }
  return seeded;
}

function knowledgeMemoryBlock(entry) {
  const date = String(entry.created_at || "").slice(0, 10) || "-";
  const lines = [`## ${date} ${entry.title}`, `- 条目: \`${entry.id}\``, `- 结论: ${truncate(entry.summary, 500)}`];
  if (entry.source_file) lines.push(`- 来源产物: ${entry.source_file}`);
  if (entry.supersedes) lines.push(`- 取代/修正: ${entry.supersedes}`);
  return lines.join("\n");
}

function knowledgeIndexLine(entry) {
  const date = String(entry.created_at || "").slice(0, 10) || "-";
  return `- ${date} | ${entry.task_id || "-"} / ${entry.step_id || "-"} | ${entry.title} | PASS | ${truncate(
    entry.summary,
    180,
  )} | ${entry.source_file || "-"}`;
}

/**
 * Refresh existing employee experience packs from the shared knowledge base:
 * - removes superseded knowledge-derived blocks/index lines from memory/task-index;
 * - preserves task-derived experience blocks (no `- 条目:` reference);
 * - rebuilds active knowledge blocks and task-index lines for that employee;
 * - optional dryRun reports changes without writing; backups are kept as *.bak.
 */
export function refreshEmployeeMemoryFromKnowledge(workspaceRoot, options = {}) {
  const dryRun = Boolean(options.dryRun);
  return withMemoryLock(workspaceRoot, () => {
    const allEntries = loadKnowledgeEntries(workspaceRoot, { includeSuperseded: true, ...options });
    const activeEntries = allEntries.filter((entry) => !entry.superseded_by?.length && entry.status !== "superseded");
    const superseded = allEntries.filter((entry) => entry.superseded_by?.length || entry.status === "superseded");
    const supersededTitles = new Set(superseded.map((entry) => entry.title).filter(Boolean));
    const activeByEmployee = new Map();
    for (const entry of activeEntries) {
      const emp = entry.employee;
      if (!emp || !SAFE_ID_RE.test(emp)) continue;
      if (!activeByEmployee.has(emp)) activeByEmployee.set(emp, []);
      activeByEmployee.get(emp).push(entry);
    }
    const employeesDir = path.join(workspaceRoot, ".agents", "employees");
    if (!fs.existsSync(employeesDir)) return [];
    const names = fs
      .readdirSync(employeesDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory() && !ent.name.startsWith("."))
      .map((ent) => ent.name);
    const report = [];
    for (const employee of names) {
      if (!SAFE_ID_RE.test(employee)) continue;
      const dir = employeeMemoryDir(workspaceRoot, employee);
      const memoryFile = path.join(dir, "memory.md");
      const indexFile = path.join(dir, "task-index.md");
      if (!fs.existsSync(memoryFile) && !fs.existsSync(indexFile)) continue;
      const memoryText = fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, "utf8") : `# 员工记忆：${employee}\n\n`;
      const indexText = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, "utf8") : "# 员工任务索引\n\n";
      const firstHeading = memoryText.indexOf("\n## ");
      const header = (firstHeading >= 0 ? memoryText.slice(0, firstHeading) : memoryText).trimEnd();
      const rawBlocks = firstHeading >= 0
        ? memoryText.slice(firstHeading + 1).split(/\n(?=## )/).map((b) => b.trim()).filter(Boolean)
        : [];
      const keptTaskBlocks = [];
      const keptKnowledgeBlocks = [];
      let removedBlocks = 0;
      for (const block of rawBlocks) {
        const m = block.match(/^- 条目:\s*`([^`]+)`/m);
        if (m) {
          if (superseded.some((e) => e.id === m[1])) removedBlocks += 1;
          else keptKnowledgeBlocks.push(block);
        } else {
          keptTaskBlocks.push(block);
        }
      }
      const active = activeByEmployee.get(employee) || [];
      const orderedActive = [...active].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      const newKnowledgeBlocks = orderedActive.map((entry) => knowledgeMemoryBlock(entry));
      const nextMemory = `${header}\n\n${[...keptTaskBlocks, ...newKnowledgeBlocks].join("\n\n")}\n`.replace(/\n{3,}/g, "\n\n");
      // task-index: remove lines for superseded entries, upsert active entry lines.
      const indexLines = indexText.split(/\r?\n/);
      const headerLines = [];
      const dataLines = [];
      for (const line of indexLines) {
        if (line.startsWith("- ")) dataLines.push(line);
        else if (line.trim()) headerLines.push(line);
      }
      const titleOfLine = (line) => line.split("|")[2]?.trim() || "";
      const keptData = dataLines.filter((line) => !supersededTitles.has(titleOfLine(line)));
      const removedIndexLines = dataLines.length - keptData.length;
      const activeByTitle = new Map(orderedActive.map((entry) => [entry.title, entry]));
      const finalData = [];
      for (const line of keptData) {
        const title = titleOfLine(line);
        if (activeByTitle.has(title)) finalData.push(knowledgeIndexLine(activeByTitle.get(title)));
        else finalData.push(line);
      }
      const existingTitles = new Set(finalData.map(titleOfLine));
      let addedIndexLines = 0;
      for (const entry of orderedActive) {
        if (!existingTitles.has(entry.title)) {
          finalData.push(knowledgeIndexLine(entry));
          addedIndexLines += 1;
        }
      }
      const nextIndex = `${(headerLines.length ? headerLines : ["# 员工任务索引"]).join("\n")}\n${finalData.length ? `\n${finalData.join("\n")}\n` : ""}`;
      const memoryChanged = nextMemory !== memoryText;
      const indexChanged = nextIndex !== indexText;
      const changed = memoryChanged || indexChanged;
      if (changed && !dryRun) {
        fs.mkdirSync(dir, { recursive: true });
        if (memoryChanged) {
          if (fs.existsSync(memoryFile)) fs.copyFileSync(memoryFile, `${memoryFile}.bak`);
          fs.writeFileSync(memoryFile, nextMemory, "utf8");
        }
        if (indexChanged) {
          if (fs.existsSync(indexFile)) fs.copyFileSync(indexFile, `${indexFile}.bak`);
          fs.writeFileSync(indexFile, nextIndex, "utf8");
        }
      }
      report.push({
        employee_id: employee,
        dir,
        removed_blocks: removedBlocks,
        active_entries: orderedActive.length,
        removed_index_lines: removedIndexLines,
        added_index_lines: addedIndexLines,
        changed,
        dry_run: dryRun,
      });
    }
    return report;
  });
}
