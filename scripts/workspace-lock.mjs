#!/usr/bin/env node
/**
 * Cross-process lock wrapper for editing shared artifacts (e.g. reports that
 * several parallel steps may touch):
 *
 *   node scripts/workspace-lock.mjs run --workspace <dir> --path <relative-file> -- <command...>
 *
 * The lock directory lives under <workspace>/.agent-flow/.locks/file-<hash>.lock
 * and is released automatically even when the wrapped command fails.
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { lockPathForFile, withFileLock } from "../lib/fs-lock.mjs";

function usage() {
  console.log(`用法:
  node scripts/workspace-lock.mjs run --workspace <dir> --path <工作区相对路径> [--timeout-ms <ms>] [--cwd <dir>] -- <command ...>

示例:
  node scripts/workspace-lock.mjs run --workspace /path/to/ws --path .agent-flow/task/FINAL-REPORT.md -- sh -c 'echo note >> "$1"' _ .agent-flow/task/FINAL-REPORT.md

说明:
  - 锁位于 <workspace>/.agent-flow/.locks/file-<sha1>.lock，跨进程互斥；
  - 被包裹命令的工作目录默认为 workspace；退出码原样返回；
  - 仅用于协调多步骤/多进程对同一共享文件的写操作，不会自动改写文件。`);
}

function parseArgs(argv) {
  const opts = {
    workspace: process.env.AGENT_FLOW_WORKSPACE || process.cwd(),
    target: "",
    timeoutMs: 60000,
    cwd: "",
    command: [],
    help: false,
  };
  let i = 0;
  if (argv[0] === "run") i = 1;
  else if (argv[0] === "--help" || argv[0] === "-h") {
    opts.help = true;
    return opts;
  }
  for (; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      opts.command = argv.slice(i + 1);
      break;
    }
    const next = () => argv[++i];
    if (arg === "--workspace") opts.workspace = path.resolve(String(next() || ""));
    else if (arg === "--path") opts.target = String(next() || "");
    else if (arg === "--timeout-ms") opts.timeoutMs = Math.max(100, Number(next()) || 60000);
    else if (arg === "--cwd") opts.cwd = path.resolve(String(next() || ""));
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return 0;
  }
  if (!opts.target) throw new Error("缺少 --path <工作区相对路径>");
  if (!opts.command.length) throw new Error("缺少要执行的命令（放在 -- 之后）");
  const lockPath = lockPathForFile(opts.workspace, opts.target);
  const result = await withFileLock(
    lockPath,
    async () => {
      const res = spawnSync(opts.command[0], opts.command.slice(1), {
        cwd: opts.cwd || opts.workspace,
        stdio: "inherit",
        env: process.env,
      });
      if (res.error) throw res.error;
      return { status: res.status ?? 1, signal: res.signal || null };
    },
    { timeoutMs: opts.timeoutMs, label: `file ${opts.target}` },
  );
  if (result.signal) return 128;
  return result.status;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`workspace-lock: ERROR: ${error.message}`);
    process.exit(1);
  });
