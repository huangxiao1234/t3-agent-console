import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

test("built-in assets stay clean: 7 roles, 3 templates, no customized assets tracked", () => {
  const roles = fs
    .readdirSync(path.join(ROOT, "assets", "roles"))
    .filter((f) => f.endsWith(".md"))
    .sort();
  assert.deepEqual(roles, [
    "analyst.md",
    "backend-dev.md",
    "designer.md",
    "frontend-dev.md",
    "implementer.md",
    "reviewer.md",
    "tester.md",
  ]);
  const templates = JSON.parse(fs.readFileSync(path.join(ROOT, "templates", "plans.json"), "utf8"));
  assert.deepEqual(
    templates.templates.map((t) => t.id),
    ["two-step", "three-step", "four-parallel"],
  );

  let tracked = "";
  try {
    tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" });
  } catch {
    tracked = "";
  }
  if (tracked) {
    const forbiddenTracked = tracked
      .split(/\r?\n/)
      .filter(Boolean)
      .filter((f) =>
        [".agent-flow/", ".agents/", ".data/", "knowledge/"].some((prefix) => f.startsWith(prefix)),
      );
    assert.deepEqual(forbiddenTracked, [], "runtime/user assets must not be tracked in console repo");
  }
});

test("console code/assets contain no domain-specific customization", () => {
  const scanDirs = ["lib", "assets", "templates", "engine", "public", "scripts", "docs"];
  const files = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === "__pycache__") continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else files.push(abs);
    }
  }
  for (const dir of scanDirs) {
    const abs = path.join(ROOT, dir);
    if (fs.existsSync(abs)) walk(abs);
  }
  files.push(path.join(ROOT, "server.mjs"));
  const pattern = /ios|iphone|ipad|seatbelt|selinux|tmpfs|zprint|why-small|content-team|knowledge\/ios|ios-knowledge/i;
  const hits = [];
  for (const file of files) {
    if (!/\.(mjs|js|json|md|py|ya?ml)$/.test(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const [idx, line] of text.split(/\r?\n/).entries()) {
      if (pattern.test(line)) hits.push(`${path.relative(ROOT, file)}:${idx + 1}: ${line.trim().slice(0, 120)}`);
    }
  }
  assert.deepEqual(hits, [], `domain-specific terms leaked into framework files:\n${hits.join("\n")}`);
});

test("README quick-start and API/CLI contract stay documented", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(readme, /## 最简使用方式：Clone 工程 \+ 在工程内开一个对话/);
  assert.match(readme, /请你使用当前这个框架，给我创建一个团队/);
  assert.match(readme, /先剪辑，然后给文案，然后给内容管理，最后给数据复盘/);
  assert.match(readme, /模拟执行一次/);
  assert.match(readme, /--workspace/);
  for (const route of [
    "/api/health",
    "/api/config",
    "/api/t3/test",
    "/api/templates",
    "/api/employees",
    "/api/workspace/bootstrap",
    "/api/tasks",
    "/api/file",
  ]) {
    assert.ok(readme.includes(route), `README missing API route ${route}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  for (const script of ["check", "test", "test:docs", "test:cli", "test:e2e", "verify"]) {
    assert.ok(pkg.scripts[script], `package.json missing script ${script}`);
  }
  const workflow = fs.readFileSync(path.join(ROOT, ".github", "workflows", "test.yml"), "utf8");
  assert.match(workflow, /pull_request:/);
  assert.match(workflow, /push:/);
  assert.match(workflow, /npm run check/);
  assert.match(workflow, /npm run test/);
  assert.match(workflow, /test:e2e|e2e-readme-mock/);
});
