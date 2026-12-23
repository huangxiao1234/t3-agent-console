import fs from "node:fs";
import path from "node:path";

function truncate(text, maxChars) {
  const s = String(text || "").trim();
  if (!maxChars || s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 1)}…`;
}

export function parseKnowledgeEntry(file) {
  const text = fs.readFileSync(file, "utf8");
  const match = text.match(/<!--\s*ios-knowledge-meta\s*([\s\S]*?)-->/);
  let meta = {};
  if (match) {
    try {
      meta = JSON.parse(match[1]);
    } catch {
      meta = {};
    }
  }
  const titleMatch = text.match(/^#\s+(.+)$/m);
  const summaryMatch = text.match(/##\s+结论摘要\s*\n([\s\S]*?)(?:\n---|\n##\s|$)/);
  return {
    file,
    fileName: path.basename(file),
    id: meta.id || path.basename(file, ".md"),
    title: meta.title || (titleMatch ? titleMatch[1].trim() : path.basename(file, ".md")),
    summary: meta.summary || (summaryMatch ? summaryMatch[1].trim() : ""),
    employee: meta.employee || "",
    task_id: meta.task_id || "",
    step_id: meta.step_id || "",
    tags: Array.isArray(meta.tags) ? meta.tags : String(meta.tags || "").split(/[,\s]+/).filter(Boolean),
    created_at: meta.created_at || "",
    source_file: meta.source_file || "",
    scope: meta.scope || "",
    supersedes: meta.supersedes || "",
  };
}

export function loadKnowledgeEntries(workspaceRoot, options = {}) {
  const knowledgeRoot = path.join(workspaceRoot, "knowledge");
  if (!fs.existsSync(knowledgeRoot)) return [];
  const dirs = options.knowledgeDirs
    ? options.knowledgeDirs
    : fs
        .readdirSync(knowledgeRoot, { withFileTypes: true })
        .filter((ent) => ent.isDirectory())
        .map((ent) => ent.name);
  const entries = [];
  for (const dirName of dirs) {
    const entriesDir = path.join(knowledgeRoot, dirName, "entries");
    if (!fs.existsSync(entriesDir)) continue;
    for (const name of fs.readdirSync(entriesDir)) {
      if (!name.endsWith(".md")) continue;
      try {
        entries.push({ ...parseKnowledgeEntry(path.join(entriesDir, name)), knowledge_dir: dirName });
      } catch {
        // skip unreadable entry
      }
    }
  }
  entries.sort((a, b) => String(b.created_at || b.id).localeCompare(String(a.created_at || a.id)));
  return entries;
}

export function tokenizeQuery(text) {
  const raw = String(text || "").toLowerCase();
  const tokens = new Set();
  for (const word of raw.match(/[a-z0-9][a-z0-9_.-]{1,}/g) || []) tokens.add(word);
  for (const match of raw.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seq = match[0];
    for (let i = 0; i < seq.length - 1; i += 1) tokens.add(seq.slice(i, i + 2));
    if (seq.length <= 6) tokens.add(seq);
  }
  return [...tokens];
}

export function searchKnowledge(workspaceRoot, query, options = {}) {
  const limit = options.limit ?? 3;
  const maxChars = options.maxChars ?? 2400;
  const entries = options.entries || loadKnowledgeEntries(workspaceRoot, options);
  const tokens = tokenizeQuery(query);
  if (!entries.length || !tokens.length) return { entries: [], text: "" };
  const scored = [];
  for (const entry of entries) {
    const title = String(entry.title || "").toLowerCase();
    const tags = entry.tags.join(" ").toLowerCase();
    const summary = String(entry.summary || "").toLowerCase();
    const employee = String(entry.employee || "").toLowerCase();
    const scope = String(entry.scope || "").toLowerCase();
    const task = String(entry.task_id || "").toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (title.includes(token)) score += 5;
      if (tags.includes(token)) score += 3;
      if (employee.includes(token)) score += 2;
      if (scope.includes(token)) score += 2;
      if (task.includes(token)) score += 1;
      if (summary.includes(token)) score += 1;
    }
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score || String(b.entry.created_at).localeCompare(String(a.entry.created_at)));
  const selected = scored.slice(0, limit).map((item) => item.entry);
  if (!selected.length) return { entries: [], text: "" };
  const lines = [
    "## 共享知识检索（框架按任务关键词自动选取的 Top-k 摘要；不是全库）",
    "> 引用时注明条目 id 与作用域；历史条目不等于当前任务 fresh 实测，如需深入可运行 `node .agents/scripts/ios-knowledge.mjs show <id>`。",
  ];
  for (const entry of selected) {
    lines.push(
      `- [${entry.id}] ${entry.title}（tags: ${entry.tags.join(",") || "-"}；员工: ${entry.employee || "-"}；任务: ${entry.task_id || "-"}）`,
    );
    lines.push(`  摘要: ${truncate(entry.summary, 420)}`);
    if (entry.source_file) lines.push(`  来源: ${entry.source_file}`);
  }
  let text = lines.join("\n");
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1)}…`;
  return { entries: selected, text };
}
