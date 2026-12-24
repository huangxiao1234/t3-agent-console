import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = path.join(ROOT, "scripts", "workspace-lock.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runLocked(workspace, target, nodeCode) {
  const child = spawn(
    process.execPath,
    [CLI, "run", "--workspace", workspace, "--path", target, "--timeout-ms", "5000", "--", process.execPath, "-e", nodeCode],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  const done = new Promise((resolve) => {
    child.on("exit", (code) => resolve({ code, stderr }));
  });
  return { child, done };
}

test("workspace-lock CLI serializes shared-file writers across processes and propagates exit codes", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ws-file-lock-"));
  try {
    fs.mkdirSync(path.join(ws, ".agent-flow"), { recursive: true });
    const target = path.join(ws, ".agent-flow", "shared.md");
    const targetArg = JSON.stringify(target);
    const codeA = `const fs=require('fs');const p=${targetArg};fs.appendFileSync(p,'A-start\\n');setTimeout(()=>{fs.appendFileSync(p,'A-end\\n');},250);`;
    const codeB = `const fs=require('fs');const p=${targetArg};fs.appendFileSync(p,'B-start\\n');setTimeout(()=>{fs.appendFileSync(p,'B-end\\n');},20);`;
    const a = runLocked(ws, ".agent-flow/shared.md", codeA);
    await sleep(100);
    const b = runLocked(ws, ".agent-flow/shared.md", codeB);
    const [ra, rb] = await Promise.all([a.done, b.done]);
    assert.equal(ra.code, 0, ra.stderr);
    assert.equal(rb.code, 0, rb.stderr);
    const lines = fs.readFileSync(target, "utf8").trim().split(/\r?\n/);
    assert.deepEqual(lines, ["A-start", "A-end", "B-start", "B-end"]);

    const fail = runLocked(ws, ".agent-flow/shared.md", "process.exit(7);");
    const rf = await fail.done;
    assert.equal(rf.code, 7);
    const lockDir = path.join(ws, ".agent-flow", ".locks");
    const leftover = fs.existsSync(lockDir) ? fs.readdirSync(lockDir).filter((n) => !n.startsWith(".")) : [];
    assert.deepEqual(leftover, [], "locks must be released after success/failure");

    const help = spawnSync(process.execPath, [CLI, "--help"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--workspace/);
    assert.match(help.stdout, /--path/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
