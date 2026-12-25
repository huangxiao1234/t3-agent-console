#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
const htmlFiles = files.filter((f) => f.endsWith(".html") && f.includes(`${path.sep}site${path.sep}`));
let failed = 0;
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (error) {
    failed += 1;
    console.error(`JS syntax FAILED: ${path.relative(ROOT, file)}\n${error.stderr?.toString() || error.message}`);
  }
}
let inlineChecked = 0;
for (const file of htmlFiles) {
  const html = fs.readFileSync(file, "utf8");
  for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    inlineChecked += 1;
    try {
      new Function(match[1]);
    } catch (error) {
      failed += 1;
      console.error(`HTML inline JS FAILED: ${path.relative(ROOT, file)}\n${error.message}`);
    }
  }
}
if (failed) {
  console.error(`check-syntax: ${failed} file(s) failed (${jsFiles.length} JS/MJS, ${inlineChecked} HTML inline)`);
  process.exit(1);
}
console.log(`check-syntax: OK (${jsFiles.length} JS/MJS, ${inlineChecked} HTML inline)`);
