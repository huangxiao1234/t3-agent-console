import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildStepContext, resolveKnowledgePolicy } from "../lib/context-builder.mjs";
import { buildStepPrompt } from "../lib/t3-bridge.mjs";
import { createEngine } from "../lib/engine.mjs";
import { taskDirOf } from "../lib/workspace.mjs";

function writeEntry(root, dirName, id, title, summary, tags = ["demo"]) {
  const dir = path.join(root, "knowledge", dirName, "entries");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${id}.md`),
    `<!-- knowledge-meta\n${JSON.stringify({ id, title, tags, created_at: "2026-12-25T00:00:00Z" })}\n-->\n# ${title}\n\n## 结论摘要\n\n${summary}\n`,
    "utf8",
  );
  const idx = path.join(root, "knowledge", dirName, "INDEX.md");
  if (!fs.existsSync(idx)) fs.writeFileSync(idx, `# ${dirName}\n`, "utf8");
}

test("knowledge_mode and knowledge_dirs enforce sharing and isolation", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-policy-"));
  try {
    writeEntry(tmp, "dev-a", "ka", "设备A验证结论", "设备A 内存统计口径", ["device", "metric"]);
    writeEntry(tmp, "dev-b", "kb", "设备B验证结论", "设备B 内存统计口径", ["device", "metric"]);

    const state = { request: "设备 内存统计口径" };
    const baseStep = { id: "s1", title: "验证", instructions: "对比设备指标" };

    // none: zero entries and prompt omits INDEX.md hint
    const noneCtx = buildStepContext({
      workspaceRoot: tmp,
      step: { ...baseStep, knowledge_mode: "none" },
      snapshot: { status: "uninitialized" },
      taskId: "t1",
      state,
      employeeId: "verifier",
      employeeName: "验证员",
      isMock: false,
    });
    assert.equal(noneCtx.knowledgeMode, "none");
    assert.equal(noneCtx.knowledgeEntries.length, 0);
    assert.equal(noneCtx.knowledgeContext, "");
    const nonePrompt = buildStepPrompt({
      taskId: "t1",
      workspaceRoot: tmp,
      state,
      step: baseStep,
      employeeId: "verifier",
      employeeName: "验证员",
      roleFile: ".agents/roles/tester.md",
      knowledgeMode: "none",
    });
    assert.doesNotMatch(nonePrompt, /INDEX\.md/);

    // scoped: only reads listed subdir
    const scopedCtx = buildStepContext({
      workspaceRoot: tmp,
      step: { ...baseStep, knowledge_mode: "scoped", knowledge_dirs: ["dev-a"] },
      snapshot: { status: "uninitialized" },
      taskId: "t1",
      state,
      employeeId: "verifier-a",
      employeeName: "验证员A",
      isMock: false,
    });
    assert.deepEqual(scopedCtx.knowledgeEntries.map((e) => e.id), ["ka"]);

    // scoped with empty dirs fails closed
    const emptyScoped = buildStepContext({
      workspaceRoot: tmp,
      step: { ...baseStep, knowledge_mode: "scoped", knowledge_dirs: [] },
      snapshot: { status: "uninitialized" },
      taskId: "t1",
      state,
      employeeId: "verifier-x",
      employeeName: "验证员X",
      isMock: false,
    });
    assert.equal(emptyScoped.knowledgeEntries.length, 0);

    // precedence: step > snapshot > planEmployee > auto
    assert.deepEqual(
      resolveKnowledgePolicy({
        step: { knowledge_mode: "auto" },
        snapshot: { knowledge_mode: "scoped", knowledge_dirs: ["dev-b"] },
        planEmployee: { knowledge_mode: "none" },
      }),
      { knowledgeMode: "scoped", knowledgeDirs: ["dev-b"] },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("reusedThreadHasHistory skips duplicate memory/auto-knowledge and compact prompt trims boilerplate", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-compact-"));
  try {
    writeEntry(tmp, "shared", "k1", "共享基准结论", "共享基准内容", ["metric"]);
    const memDir = path.join(tmp, ".agents", "employees", "analyst");
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, "playbook.md"), "# P\n" + "方法经验\n".repeat(1000), "utf8");
    fs.writeFileSync(path.join(memDir, "memory.md"), "# M\n" + "长期事实\n".repeat(1000), "utf8");
    fs.writeFileSync(path.join(memDir, "task-index.md"), "# I\n" + "- 索引记录\n".repeat(1000), "utf8");

    const state = { request: "共享基准分析" };
    const step = { id: "s1", title: "分析", instructions: "输出结论", outputs: ["out.md"], acceptance: ["ok"] };

    // First launch: memory injected, capped <= 2800 chars
    const firstCtx = buildStepContext({
      workspaceRoot: tmp,
      step,
      snapshot: { status: "uninitialized" },
      taskId: "t1",
      state,
      employeeId: "analyst",
      employeeName: "分析师",
      isMock: false,
      reusedThreadHasHistory: false,
    });
    assert.ok(firstCtx.employeeMemory.length > 0);
    assert.ok(firstCtx.employeeMemory.length <= 2800, `expected <= 2800, got ${firstCtx.employeeMemory.length}`);
    assert.equal(firstCtx.knowledgeEntries.length, 1);

    // Reused CLI thread (cannot reset history): skip duplicate memory & auto knowledge
    const reusedCtx = buildStepContext({
      workspaceRoot: tmp,
      step,
      snapshot: { status: "active", threadId: "cli:1", last_task_id: "t0" },
      taskId: "t1",
      state,
      employeeId: "analyst",
      employeeName: "分析师",
      isMock: false,
      reusedThreadHasHistory: true,
    });
    assert.equal(reusedCtx.employeeMemory, "");
    assert.equal(reusedCtx.knowledgeEntries.length, 0);

    // Explicit knowledge_mode: "scoped" still injects trimmed knowledge on reused thread
    const reusedScoped = buildStepContext({
      workspaceRoot: tmp,
      step: { ...step, knowledge_mode: "scoped", knowledge_dirs: ["shared"] },
      snapshot: { status: "active", threadId: "cli:1", last_task_id: "t0" },
      taskId: "t1",
      state,
      employeeId: "analyst",
      employeeName: "分析师",
      isMock: false,
      reusedThreadHasHistory: true,
    });
    assert.equal(reusedScoped.employeeMemory, "");
    assert.equal(reusedScoped.knowledgeEntries.length, 1);

    const common = {
      taskId: "t1",
      workspaceRoot: tmp,
      state,
      step,
      employeeId: "analyst",
      employeeName: "分析师",
      roleFile: ".agents/roles/analyst.md",
      experienceInbox: ".agents/employees/analyst/inbox/t1--s1.md",
      dispatchId: "d1",
    };
    const fullPrompt = buildStepPrompt({ ...common, compact: false });
    const compactPrompt = buildStepPrompt({ ...common, compact: true });
    assert.match(fullPrompt, /请先完整阅读并严格遵守角色规范/);
    assert.doesNotMatch(compactPrompt, /请先完整阅读/);
    assert.ok(compactPrompt.length < fullPrompt.length * 0.65, `compact=${compactPrompt.length}, full=${fullPrompt.length}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("engine validates knowledge_mode and rejects unsafe knowledge_dirs", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "engine-kb-"));
  try {
    const engine = createEngine();
    const taskDir = taskDirOf(tmp, "t-ok");
    fs.mkdirSync(taskDir, { recursive: true });
    const validPlan = path.join(taskDir, "plan.json");
    fs.writeFileSync(
      validPlan,
      JSON.stringify({
        employees: {
          a: { name: "A", role_file: ".agents/roles/a.md", knowledge_mode: "scoped", knowledge_dirs: ["dev-a"] },
        },
        steps: [
          {
            id: "s1",
            employee: "a",
            knowledge_mode: "scoped",
            knowledge_dirs: ["dev-a"],
            outputs: ["out.md"],
          },
        ],
      }),
      "utf8",
    );
    const res = await engine.init(tmp, { taskDir, taskId: "t-ok", request: "ok", planPath: validPlan, maxRetries: 0 });
    assert.equal(res.task_status, "RUNNING");

    const badDir = taskDirOf(tmp, "t-bad");
    fs.mkdirSync(badDir, { recursive: true });
    const badPlan = path.join(badDir, "plan.json");
    fs.writeFileSync(
      badPlan,
      JSON.stringify({
        steps: [{ id: "s1", employee: "a", knowledge_mode: "scoped", knowledge_dirs: ["../secret"] }],
      }),
      "utf8",
    );
    await assert.rejects(
      () => engine.init(tmp, { taskDir: badDir, taskId: "t-bad", request: "bad", planPath: badPlan, maxRetries: 0 }),
      /knowledge_dirs/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
