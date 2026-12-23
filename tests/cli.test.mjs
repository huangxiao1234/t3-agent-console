import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = path.join(ROOT, "scripts", "employee-memory.mjs");

function runCli(args, { cwd = ROOT, env = {} } = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.AGENT_FLOW_WORKSPACE;
  delete cleanEnv.AGENT_CONSOLE_WORKSPACE;
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: { ...cleanEnv, ...env },
    encoding: "utf8",
  });
}

test("employee-memory CLI resolves workspace consistently via flag, env and cwd", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "cli-emp-ws-"));
  try {
    const added = runCli([
      "add",
      "--workspace",
      ws,
      "--employee",
      "cli-tester",
      "--task",
      "cli-task",
      "--step",
      "step-1",
      "--title",
      "CLI 测试任务",
      "--summary",
      "CLI 写入经验",
      "--facts",
      "事实 A",
      "--methods",
      "方法 B",
      "--pitfalls",
      "踩坑 C",
    ]);
    assert.equal(added.status, 0, added.stderr);

    const variations = [
      { args: ["list", "--workspace", ws], opts: {} },
      { args: ["list"], opts: { cwd: ROOT, env: { AGENT_FLOW_WORKSPACE: ws } } },
      { args: ["list"], opts: { cwd: ROOT, env: { AGENT_CONSOLE_WORKSPACE: ws } } },
      { args: ["list"], opts: { cwd: ws } },
    ];
    for (const v of variations) {
      const res = runCli(v.args, v.opts);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /cli-tester\s+tasks=1/, JSON.stringify(v));
    }

    const show = runCli(["show", "cli-tester", "--workspace", ws]);
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /CLI 测试任务/);
    assert.match(show.stdout, /方法 B/);

    const preview = runCli(["preview", "cli-tester"], { env: { AGENT_FLOW_WORKSPACE: ws } });
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /员工长期经验包/);

    const missing = runCli(["show", "nobody", "--workspace", ws]);
    assert.notEqual(missing.status, 0);

    const help = runCli(["--help"]);
    assert.match(help.stdout + help.stderr, /--workspace/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("employee-memory CLI knowledge search and host-watch help are runnable", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "cli-emp-kb-"));
  try {
    const entries = path.join(ws, "knowledge", "demo", "entries");
    fs.mkdirSync(entries, { recursive: true });
    fs.writeFileSync(
      path.join(entries, "k1.md"),
      `<!-- knowledge-meta\n${JSON.stringify({
        id: "k1",
        title: "演示知识条目",
        employee: "researcher",
        tags: ["demo"],
        created_at: "2026-01-01T00:00:00Z",
      })}\n-->\n# 演示知识条目\n\n## 结论摘要\n\n演示知识关键词命中内容。\n`,
      "utf8",
    );
    const res = runCli(["knowledge", "--workspace", ws, "--q", "演示知识关键词"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /演示知识条目/);

    const hw = spawnSync(process.execPath, [path.join(ROOT, "scripts", "host-watch.mjs"), "--help"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(hw.status, 0);
    assert.match(hw.stdout, /--task/);
    assert.match(hw.stdout, /--all-running/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
