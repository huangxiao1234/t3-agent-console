import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  employeeInboxPath,
  employeeInboxRelativePath,
  formatEmployeeMemoryForPrompt,
  formatTaskCheckpoint,
  recordEmployeeExperience,
  readEmployeeMemory,
  refreshEmployeeMemoryFromKnowledge,
  seedEmployeeMemoryFromKnowledge,
} from "../lib/employee-memory.mjs";
import { searchKnowledge } from "../lib/knowledge-context.mjs";
import { resolveContextPolicy } from "../lib/context-policy.mjs";
import { buildStepPrompt } from "../lib/t3-bridge.mjs";
import { createEngine } from "../lib/engine.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { createTaskRunner } from "../lib/runner.mjs";
import { taskDirOf, taskStatePath } from "../lib/workspace.mjs";

function writeKnowledgeEntry(root, id, meta, summary) {
  const dir = path.join(root, "knowledge", "demo", "entries");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.md`);
  fs.writeFileSync(
    file,
    `<!-- knowledge-meta\n${JSON.stringify({ id, ...meta }, null, 2)}\n-->\n# ${meta.title}\n\n## 结论摘要\n\n${summary}\n\n---\n> 来源：${meta.source_file || "-"}\n`,
    "utf8",
  );
  return file;
}

test("employee memory: inbox experience card, fallback summary, dedupe and prompt injection", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "emp-mem-"));
  try {
    const inbox = employeeInboxPath(tmp, "analyst", "task-1", "step-a");
    fs.mkdirSync(path.dirname(inbox), { recursive: true });
    fs.writeFileSync(
      inbox,
      [
        "## 新事实",
        "- 事实 A：示例指标 X 表示压缩容量",
        "## 新方法或命令",
        "- 先做只读状态检查再运行采集命令",
        "## 踩坑或反例",
        "- 不要把两个不同口径的字段相除当比例",
        "## 可复用产物",
        "- .agent-flow/task-1/reports/a.md",
      ].join("\n"),
      "utf8",
    );
    const first = recordEmployeeExperience(tmp, "analyst", {
      task_id: "task-1",
      step_id: "step-a",
      title: "测试任务",
      summary: "完成了关键分析 [EXP]",
      artifacts: [".agent-flow/task-1/reports/a.md"],
    });
    assert.equal(first.inbox_ingested, true);
    assert.equal(first.duplicate, false);
    assert.equal(fs.existsSync(inbox), false, "inbox file should be archived after ingest");
    assert.ok(fs.existsSync(path.join(first.dir, "inbox", "processed")));

    const mem = readEmployeeMemory(tmp, "analyst", {
      maxPlaybookChars: 9999,
      maxMemoryChars: 9999,
      maxTaskIndexChars: 9999,
    });
    assert.match(mem.memory, /事实 A/);
    assert.match(mem.memory, /测试任务/);
    assert.match(mem.playbook, /只读状态检查/);
    assert.match(mem.playbook, /不要把两个不同口径/);
    assert.match(mem.taskIndex, /task-1 \/ step-a/);

    const second = recordEmployeeExperience(tmp, "analyst", {
      task_id: "task-1",
      step_id: "step-a",
      title: "测试任务",
      summary: "重复调用",
    });
    assert.equal(second.duplicate, true);
    const indexLines = fs
      .readFileSync(path.join(first.dir, "task-index.md"), "utf8")
      .split("\n")
      .filter((l) => l.includes("task-1 / step-a"));
    assert.equal(indexLines.length, 1, "duplicate task/step must not append twice");

    const injected = formatEmployeeMemoryForPrompt(tmp, "analyst", { maxTotalChars: 600 });
    assert.match(injected, /员工长期经验包/);
    assert.ok(injected.length <= 601, "injected memory should respect maxTotalChars");

    const fallback = recordEmployeeExperience(tmp, "analyst", {
      task_id: "task-2",
      step_id: "step-b",
      title: "无 inbox 任务",
      summary: "只有自动摘要",
      artifacts: [".agent-flow/task-2/out.md"],
    });
    assert.equal(fallback.inbox_ingested, false);
    const mem2 = readEmployeeMemory(tmp, "analyst", {
      maxPlaybookChars: 9999,
      maxMemoryChars: 9999,
      maxTaskIndexChars: 9999,
    });
    assert.match(mem2.memory, /无 inbox 任务/);
    assert.match(mem2.taskIndex, /task-2 \/ step-b/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("mock experience is tagged and excluded from real-mode memory injection", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "emp-mem-mock-"));
  try {
    recordEmployeeExperience(tmp, "analyst", {
      task_id: "mock-task",
      step_id: "mock-step",
      title: "模拟任务",
      summary: "演示模式占位结论",
      mock: true,
    });
    recordEmployeeExperience(tmp, "analyst", {
      task_id: "real-task",
      step_id: "real-step",
      title: "真实任务",
      summary: "真实结论",
    });
    const all = readEmployeeMemory(tmp, "analyst", {
      maxPlaybookChars: 9999,
      maxMemoryChars: 9999,
      maxTaskIndexChars: 9999,
    });
    assert.match(all.memory, /演示模式占位结论/);
    assert.match(all.taskIndex, /\[mock\]/);
    assert.match(all.memory, /真实结论/);

    const realOnly = readEmployeeMemory(tmp, "analyst", {
      maxPlaybookChars: 9999,
      maxMemoryChars: 9999,
      maxTaskIndexChars: 9999,
      excludeMock: true,
    });
    assert.doesNotMatch(realOnly.memory, /演示模式占位结论/);
    assert.doesNotMatch(realOnly.taskIndex, /mock-task/);
    assert.match(realOnly.memory, /真实结论/);
    assert.match(realOnly.taskIndex, /real-task/);
    const prompt = formatEmployeeMemoryForPrompt(tmp, "analyst", { excludeMock: true });
    assert.doesNotMatch(prompt, /演示模式占位结论/);
    assert.match(prompt, /真实结论/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("knowledge top-k retrieval returns relevant summaries and respects char cap", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-topk-"));
  try {
    writeKnowledgeEntry(
      tmp,
      "e1",
      {
        title: "演示知识：压缩口径",
        employee: "researcher-a",
        task_id: "t1",
        step_id: "s1",
        tags: ["metric", "compressor"],
        created_at: "2026-12-23T11:00:00Z",
        source_file: ".agent-flow/t1/r1.md",
      },
      "演示知识条目：压缩/换出指标三层口径说明。",
    );
    writeKnowledgeEntry(
      tmp,
      "e2",
      {
        title: "演示知识：文件系统",
        employee: "researcher-b",
        task_id: "t2",
        step_id: "s2",
        tags: ["filesystem", "apfs"],
        created_at: "2026-12-23T10:00:00Z",
        source_file: ".agent-flow/t2/r2.md",
      },
      "演示知识条目：系统没有内存文件系统，临时目录走磁盘文件系统页。",
    );
    writeKnowledgeEntry(
      tmp,
      "e3",
      {
        title: "演示知识：保留计数",
        employee: "researcher-c",
        task_id: "t3",
        step_id: "s3",
        tags: ["counter", "reserved"],
        created_at: "2026-12-23T12:00:00Z",
        source_file: ".agent-flow/t3/r3.md",
      },
      "演示知识条目：保留计数是启动期 wired 保留。",
    );

    const metricResult = searchKnowledge(tmp, "压缩器 三层口径", { limit: 2, maxChars: 500 });
    assert.equal(metricResult.entries[0].id, "e1");
    assert.match(metricResult.text, /共享知识检索/);
    assert.match(metricResult.text, /e1/);
    assert.ok(metricResult.text.length <= 501);
    assert.doesNotMatch(metricResult.text, /演示知识：文件系统/);

    const fsKnowledge = searchKnowledge(tmp, "文件系统 磁盘", { limit: 1 });
    assert.equal(fsKnowledge.entries[0].id, "e2");
    const none = searchKnowledge(tmp, "zzzz-not-found", { limit: 3 });
    assert.equal(none.text, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("knowledge search/seed skip superseded entries and honor erratum/updated_at", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-supersede-"));
  try {
    writeKnowledgeEntry(
      tmp,
      "old1",
      {
        title: "旧结论：演示机制不存在",
        employee: "researcher-old",
        task_id: "t-old",
        tags: ["demo", "mount"],
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-24T00:00:00Z",
        superseded_by: "new1",
        source_file: ".agent-flow/old/r.md",
      },
      "旧结论说无法挂载、无增量。",
    );
    writeKnowledgeEntry(
      tmp,
      "new1",
      {
        title: "更正结论：演示机制已成功挂载",
        employee: "researcher-new",
        task_id: "t-new",
        tags: ["demo", "mount"],
        created_at: "2026-12-24T00:00:00Z",
        updated_at: "2026-12-24T01:00:00Z",
        source_file: ".agent-flow/new/r.md",
      },
      "更正结论：挂载成功，数据增加体现在外部页。",
    );
    writeKnowledgeEntry(
      tmp,
      "errata1",
      {
        title: "勘误注记条目",
        employee: "researcher-err",
        task_id: "t-err",
        tags: ["demo", "mount"],
        created_at: "2026-12-24T02:00:00Z",
        erratum: "部分数值已更正，以更正条目为准",
      },
      "带勘误注记但仍有效的摘要。",
    );
    const res = searchKnowledge(tmp, "挂载 演示机制", { limit: 5 });
    assert.equal(res.entries.some((e) => e.id === "old1"), false, "superseded entry must not be returned by default");
    assert.equal(res.entries.some((e) => e.id === "new1"), true);
    assert.doesNotMatch(res.text, /旧结论：演示机制不存在/);

    const resAll = searchKnowledge(tmp, "挂载 演示机制", { limit: 5, includeSuperseded: true });
    assert.equal(resAll.entries.some((e) => e.id === "old1"), true);
    assert.match(resAll.text, /已取代→new1/);

    const errata = searchKnowledge(tmp, "勘误注记条目", { limit: 2 });
    assert.equal(errata.entries[0].id, "errata1");
    assert.match(errata.text, /勘误注记/);

    const seeded = seedEmployeeMemoryFromKnowledge(tmp);
    assert.equal(seeded.some((s) => s.employee_id === "researcher-old"), false, "seed must skip superseded entries");
    assert.equal(seeded.some((s) => s.employee_id === "researcher-new"), true);
    assert.equal(seeded.some((s) => s.employee_id === "researcher-err"), true);
    const mem = readEmployeeMemory(tmp, "researcher-new", { maxPlaybookChars: 9999, maxMemoryChars: 9999, maxTaskIndexChars: 9999 });
    assert.match(mem.memory, /更正结论/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("seed employee memory from knowledge is idempotent", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-seed-"));
  try {
    writeKnowledgeEntry(
      tmp,
      "s1",
      {
        title: "已有条目",
        employee: "researcher-a",
        task_id: "t1",
        step_id: "step1",
        tags: ["metric"],
        created_at: "2026-12-23T11:00:00Z",
        source_file: ".agent-flow/t1/r1.md",
      },
      "摘要内容",
    );
    const first = seedEmployeeMemoryFromKnowledge(tmp);
    assert.equal(first.length, 1);
    assert.equal(first[0].skipped, false);
    const mem = readEmployeeMemory(tmp, "researcher-a", {
      maxPlaybookChars: 9999,
      maxMemoryChars: 9999,
      maxTaskIndexChars: 9999,
    });
    assert.match(mem.memory, /摘要内容/);
    assert.match(mem.taskIndex, /t1 \/ step1/);
    const second = seedEmployeeMemoryFromKnowledge(tmp);
    assert.equal(second[0].skipped, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("refresh employee memory drops superseded knowledge blocks while preserving task experience", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-refresh-"));
  try {
    writeKnowledgeEntry(
      tmp,
      "old-refresh",
      {
        title: "旧结论 refresh",
        employee: "researcher-refresh",
        task_id: "t-old",
        step_id: "s-old",
        tags: ["demo"],
        created_at: "2026-12-01T00:00:00Z",
        superseded_by: "new-refresh",
        source_file: ".agent-flow/old/r.md",
      },
      "旧摘要不应保留。",
    );
    writeKnowledgeEntry(
      tmp,
      "new-refresh",
      {
        title: "更正结论 refresh",
        employee: "researcher-refresh",
        task_id: "t-new",
        step_id: "s-new",
        tags: ["demo"],
        created_at: "2026-12-24T00:00:00Z",
        source_file: ".agent-flow/new/r.md",
      },
      "更正摘要应被刷新写入。",
    );
    const dir = path.join(tmp, ".agents", "employees", "researcher-refresh");
    fs.mkdirSync(dir, { recursive: true });
    const oldMemory = [
      "# 员工记忆：researcher-refresh",
      "",
      "> 由共享知识库历史条目种子化（仅摘要；完整证据见各条目 source_file）。",
      "",
      "## 2026-12-01 旧结论 refresh",
      "- 条目: `old-refresh`",
      "- 结论: 旧摘要不应保留。",
      "- 来源产物: .agent-flow/old/r.md",
      "",
      "## 2026-12-02 task-keep / step-keep — 任务经验",
      "- 结论: 任务自身经验应保留。",
      "- 产物: .agent-flow/x.md",
      "",
    ].join("\n");
    const oldIndex = [
      "# 员工任务索引",
      "",
      "- 2026-12-01 | t-old / s-old | 旧结论 refresh | PASS | 旧摘要不应保留。 | .agent-flow/old/r.md",
      "- 2026-12-02 | task-keep / step-keep | 任务经验 | PASS | 任务自身经验应保留。 | .agent-flow/x.md",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dir, "memory.md"), oldMemory, "utf8");
    fs.writeFileSync(path.join(dir, "task-index.md"), oldIndex, "utf8");

    const dry = refreshEmployeeMemoryFromKnowledge(tmp, { dryRun: true });
    assert.equal(dry.length, 1);
    assert.equal(dry[0].changed, true);
    assert.equal(dry[0].removed_blocks, 1);
    assert.equal(fs.readFileSync(path.join(dir, "memory.md"), "utf8"), oldMemory, "dry-run must not modify files");

    const res = refreshEmployeeMemoryFromKnowledge(tmp);
    assert.equal(res[0].changed, true);
    const mem = fs.readFileSync(path.join(dir, "memory.md"), "utf8");
    assert.match(mem, /任务自身经验应保留/);
    assert.doesNotMatch(mem, /旧结论 refresh|旧摘要不应保留/);
    assert.match(mem, /更正结论 refresh/);
    assert.match(mem, /更正摘要应被刷新写入/);
    const idx = fs.readFileSync(path.join(dir, "task-index.md"), "utf8");
    assert.match(idx, /任务经验/);
    assert.doesNotMatch(idx, /旧结论 refresh/);
    assert.match(idx, /更正结论 refresh/);
    assert.ok(fs.existsSync(path.join(dir, "memory.md.bak")));
    assert.ok(fs.existsSync(path.join(dir, "task-index.md.bak")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("context policy resolution + prompt injection fields", () => {
  assert.deepEqual(
    resolveContextPolicy({ step: { context_policy: "auto" }, snapshot: { status: "uninitialized" }, taskId: "t" }),
    { requested: "auto", mode: "fresh", freshContext: true },
  );
  assert.deepEqual(
    resolveContextPolicy({
      step: { context_policy: "auto" },
      snapshot: { status: "active", threadId: "mcp:x", last_task_id: "t" },
      taskId: "t",
    }),
    { requested: "auto", mode: "resume", freshContext: false },
  );
  assert.equal(
    resolveContextPolicy({ step: { context_policy: "checkpoint" }, snapshot: { status: "active", threadId: "mcp:x", last_task_id: "t" }, taskId: "t" }).mode,
    "checkpoint",
  );
  assert.equal(
    resolveContextPolicy({ step: { context_policy: "fresh" }, snapshot: { status: "active", threadId: "mcp:x", last_task_id: "t" }, taskId: "t" }).freshContext,
    true,
  );

  const checkpoint = formatTaskCheckpoint(
    {
      request: "研究演示内存",
      steps: [
        { id: "s1", employee: "a", status: "PASS", summary: "步骤一完成", artifacts: ["a.md"] },
        { id: "s2", employee: "a", status: "PENDING", title: "步骤二", inputs: ["a.md"], outputs: ["b.md"] },
      ],
    },
    { id: "s2", title: "步骤二", inputs: ["a.md"], outputs: ["b.md"] },
  );
  assert.match(checkpoint, /任务 Checkpoint/);
  assert.match(checkpoint, /步骤一完成/);

  const prompt = buildStepPrompt({
    taskId: "t",
    workspaceRoot: "/tmp/workspace",
    state: { request: "演示内存研究" },
    step: {
      id: "s2",
      title: "步骤二",
      instructions: "继续分析",
      inputs: ["a.md"],
      outputs: ["b.md"],
      acceptance: ["ok"],
      context_policy: "checkpoint",
    },
    employeeId: "analyst",
    employeeName: "分析师",
    roleFile: ".agents/roles/analyst.md",
    contextMode: "checkpoint",
    employeeMemory: "## 员工长期经验包\n- 记忆内容",
    knowledgeContext: "## 共享知识检索\n- [id] 条目",
    taskCheckpoint: checkpoint,
    experienceInbox: ".agents/employees/analyst/inbox/t--s2.md",
  });
  assert.match(prompt, /上下文模式: checkpoint/);
  assert.match(prompt, /员工长期经验包/);
  assert.match(prompt, /共享知识检索/);
  assert.match(prompt, /任务 Checkpoint/);
  assert.match(prompt, /experience|inbox|可选经验沉淀/);
  assert.match(prompt, /只读当前步骤必要文件/);
  assert.doesNotMatch(prompt, /共享知识库: 工作区存在/, "injected top-k should replace full-index hint");
});

test("runner: fresh/checkpoint context modes inject memory + knowledge and record experience on PASS", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runner-ctx-"));
  const root = tmp;
  try {
    fs.mkdirSync(path.join(root, ".agents", "roles"), { recursive: true });
    fs.writeFileSync(path.join(root, ".agents", "roles", "analyst.md"), "# analyst\n", "utf8");
    writeKnowledgeEntry(
      root,
      "k1",
      {
        title: "演示内存研究已知知识",
        employee: "other",
        task_id: "old",
        step_id: "old",
        tags: ["demo", "memory"],
        created_at: "2026-12-23T10:00:00Z",
        source_file: ".agent-flow/old/r.md",
      },
      "已知关键结论：测试知识条目内容。",
    );
    const taskId = "mem-task";
    const taskDir = taskDirOf(root, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    const plan = {
      employees: { analyst: { name: "分析师", role_file: ".agents/roles/analyst.md" } },
      steps: [
        {
          id: "s1",
          title: "演示内存研究第一步",
          employee: "analyst",
          depends_on: [],
          instructions: "调研演示内存",
          inputs: [],
          outputs: [".agent-flow/mem-task/out/s1.md"],
          acceptance: ["s1 done"],
          context_policy: "fresh",
          max_retries: 1,
        },
        {
          id: "s2",
          title: "演示内存研究第二步",
          employee: "analyst",
          depends_on: ["s1"],
          instructions: "继续补充",
          inputs: [".agent-flow/mem-task/out/s1.md"],
          outputs: [".agent-flow/mem-task/out/s2.md"],
          acceptance: ["s2 done"],
          context_policy: "checkpoint",
          max_retries: 1,
        },
      ],
    };
    const planPath = path.join(taskDir, "plan.json");
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");
    const engine = createEngine();
    await engine.init(root, { taskDir, taskId, request: "演示内存研究测试知识", planPath, maxRetries: 1 });

    class RecordingBridge extends MockBridge {
      constructor(options) {
        super(options);
        this.sent = [];
      }
      async send(args) {
        this.sent.push(args);
        return super.send(args);
      }
    }
    const bridge = new RecordingBridge({ delayMs: 5 });
    const runner = createTaskRunner({
      engine,
      getConfig: () => ({ workspaceRoot: root, mode: "mock", waitTimeoutMs: 10000 }),
      getBridge: () => bridge,
    });
    runner.start(taskId);
    await runner.waitForIdle(taskId);

    const state = JSON.parse(fs.readFileSync(taskStatePath(root, taskId), "utf8"));
    assert.equal(state.status, "DONE", JSON.stringify({ status: state.status, last_error: state.last_error }));
    assert.equal(bridge.sent.length, 1, "s2 should reuse the analyst thread via send");
    const s2Send = bridge.sent[0];
    assert.equal(s2Send.freshContext, true);
    assert.match(s2Send.message, /上下文模式: checkpoint/);
    assert.match(s2Send.message, /任务 Checkpoint/);
    assert.match(s2Send.message, /员工长期经验包/);
    assert.match(s2Send.message, /共享知识检索/);
    assert.match(s2Send.message, /已知关键结论/);

    const dir = path.join(root, ".agents", "employees", "analyst");
    assert.ok(fs.existsSync(path.join(dir, "task-index.md")));
    assert.ok(fs.existsSync(path.join(dir, "memory.md")));
    const taskIndex = fs.readFileSync(path.join(dir, "task-index.md"), "utf8");
    assert.match(taskIndex, /mem-task \/ s1/);
    assert.match(taskIndex, /mem-task \/ s2/);
    assert.ok(fs.existsSync(path.join(dir, "inbox")));
    assert.equal(
      employeeInboxRelativePath("analyst", taskId, "s2"),
      ".agents/employees/analyst/inbox/mem-task--s2.md",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
