#!/usr/bin/env node
/**
 * Install the `t3-agent-console` SKILL.md into standard local agent skill directories
 * so any conversation in any repository can invoke this framework on demand.
 *
 *   node scripts/install-skill.mjs [--target agents|codex|gemini|all] [--dir <customSkillsDir>] [--force]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_NAME = "t3-agent-console";
const SOURCE = fileURLToPath(new URL(`../skills/${SKILL_NAME}/SKILL.md`, import.meta.url));

function usage() {
  console.log(`用法:
  node scripts/install-skill.mjs [--target agents|codex|gemini|all] [--dir <自定义 skills 目录>] [--force]

说明:
  - 默认安装到 ~/.agents/skills/${SKILL_NAME}/SKILL.md；
  - --target codex   安装到 ~/.codex/skills/${SKILL_NAME}/SKILL.md；
  - --target gemini  安装到 ~/.gemini/config/skills/${SKILL_NAME}/SKILL.md；
  - --target all     安装到以上全部目录；
  - 若目标已存在且内容不同，默认拒绝覆盖，需显式添加 --force。`);
}

function resolveTargets(opts) {
  if (opts.dir) return [path.resolve(opts.dir)];
  const home = os.homedir();
  const map = {
    agents: path.join(home, ".agents", "skills"),
    codex: path.join(home, ".codex", "skills"),
    gemini: path.join(home, ".gemini", "config", "skills"),
  };
  if (opts.target === "all") return Object.values(map);
  if (opts.target in map) return [map[opts.target]];
  throw new Error(`未知 target: ${opts.target}（可选 agents|codex|gemini|all）`);
}

function parseArgs(argv) {
  const opts = { target: "agents", dir: "", force: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--target") opts.target = String(argv[++i] || "").trim().toLowerCase();
    else if (arg === "--dir") opts.dir = String(argv[++i] || "").trim();
    else if (arg === "--force") opts.force = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return 0;
  }
  const sourceBuf = fs.readFileSync(SOURCE);
  const targets = resolveTargets(opts);
  for (const baseDir of targets) {
    const destDir = path.join(baseDir, SKILL_NAME);
    const dest = path.join(destDir, "SKILL.md");
    fs.mkdirSync(destDir, { recursive: true });
    if (!fs.existsSync(dest)) {
      fs.copyFileSync(SOURCE, dest, fs.constants.COPYFILE_EXCL);
      console.log(`已安装 ${dest}`);
    } else if (sourceBuf.equals(fs.readFileSync(dest))) {
      console.log(`已是最新 ${dest}`);
    } else if (opts.force) {
      fs.copyFileSync(SOURCE, dest);
      console.log(`已覆盖更新 ${dest}`);
    } else {
      throw new Error(`目标文件已存在且内容不同：${dest}；如需覆盖请添加 --force`);
    }
  }
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
