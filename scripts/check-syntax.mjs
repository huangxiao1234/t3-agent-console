#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolvePython } from "../lib/python.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const python = resolvePython();
const SKIP_DIRS = new Set([".git", "node_modules", ".data", ".agent-flow", ".agents", "knowledge", "__pycache__"]);
const files = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(abs);
    else files.push(abs);
  }
}
walk(ROOT);
const jsFiles = files.filter((f) => /\.(js|mjs)$/.test(f));
const pyFiles = files.filter((f) => f.endsWith(".py"));
let failed = 0;
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (error) {
    failed += 1;
    console.error(`JS syntax FAILED: ${path.relative(ROOT, file)}\n${error.stderr?.toString() || error.message}`);
  }
}
for (const file of pyFiles) {
  try {
    execFileSync(
      python,
      ["-c", "import sys; compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec')", file],
      { stdio: "pipe" },
    );
  } catch (error) {
    failed += 1;
    console.error(`Python compile FAILED: ${path.relative(ROOT, file)}\n${error.stderr?.toString() || error.message}`);
  }
}
if (failed) {
  console.error(`check-syntax: ${failed} file(s) failed (${jsFiles.length} JS/MJS, ${pyFiles.length} Python)`);
  process.exit(1);
}
console.log(`check-syntax: OK (${jsFiles.length} JS/MJS, ${pyFiles.length} Python)`);
