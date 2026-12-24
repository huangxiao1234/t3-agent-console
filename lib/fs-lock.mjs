import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readOwner(lockDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
  } catch {
    return null;
  }
}

function isStale(lockDir, staleMs) {
  let stat;
  try {
    stat = fs.statSync(lockDir);
  } catch {
    return false;
  }
  const owner = readOwner(lockDir);
  if (owner && owner.pid && owner.host === os.hostname()) {
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (error) {
      if (error.code === "ESRCH") return true;
      // EPERM means the process exists but belongs to another user: not stale.
      return false;
    }
  }
  return Date.now() - stat.mtimeMs > staleMs;
}

/**
 * Cross-process mutex based on an atomic mkdir lock directory.
 * Lock is released in a finally block; dead-pid locks on the same host or locks
 * older than staleMs on remote hosts are considered stale and reclaimed.
 */
export async function withFileLock(lockPath, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30000;
  const staleMs = options.staleMs ?? 60 * 60 * 1000;
  const pollMs = options.pollMs ?? 50;
  const label = options.label || path.basename(lockPath);
  const deadline = Date.now() + timeoutMs;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      fs.mkdirSync(lockPath);
      fs.writeFileSync(
        path.join(lockPath, "owner.json"),
        JSON.stringify({ pid: process.pid, host: os.hostname(), createdAt: new Date().toISOString(), label }),
        "utf8",
      );
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (isStale(lockPath, staleMs)) {
        try {
          fs.rmSync(lockPath, { recursive: true, force: true });
        } catch {
          // another waiter may have reclaimed it
        }
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`等待工作区锁超时（${label}，${timeoutMs}ms）: ${lockPath}`);
      }
      await sleep(pollMs);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.rmSync(lockPath, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

export function lockDirOf(workspaceRoot) {
  return path.join(path.resolve(workspaceRoot), ".agent-flow", ".locks");
}

export function lockPathForTask(workspaceRoot, taskId) {
  return path.join(lockDirOf(workspaceRoot), `task-${taskId}.lock`);
}

export function lockPathForRegistry(workspaceRoot) {
  return path.join(lockDirOf(workspaceRoot), "registry.lock");
}

export function lockPathForEmployee(workspaceRoot, employeeId) {
  return path.join(lockDirOf(workspaceRoot), `employee-${employeeId}.lock`);
}

export function lockPathForFile(workspaceRoot, targetPath) {
  const root = path.resolve(workspaceRoot);
  const abs = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(root, targetPath);
  const rel = path.relative(root, abs).split(path.sep).join("/");
  const hash = crypto.createHash("sha1").update(rel).digest("hex").slice(0, 12);
  return path.join(lockDirOf(root), `file-${hash}.lock`);
}

export function lockPathForRunLease(workspaceRoot, taskId) {
  return path.join(lockDirOf(workspaceRoot), `run-${taskId}.lease`);
}

/**
 * Non-blocking cross-process task run lease. Returns { acquired: true, release }
 * or { acquired: false, owner } when another live process owns the task.
 * Stale leases (dead local pid or remote host older than staleMs) are reclaimed.
 */
export function tryAcquireRunLease(workspaceRoot, taskId, options = {}) {
  const lockPath = lockPathForRunLease(workspaceRoot, taskId);
  const staleMs = options.staleMs ?? 24 * 60 * 60 * 1000;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tryCreate = () => {
    try {
      fs.mkdirSync(lockPath);
      fs.writeFileSync(
        path.join(lockPath, "owner.json"),
        JSON.stringify({
          pid: process.pid,
          host: os.hostname(),
          createdAt: new Date().toISOString(),
          label: options.label || `run ${taskId}`,
        }),
        "utf8",
      );
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
  };
  if (!tryCreate()) {
    if (isStale(lockPath, staleMs)) {
      try {
        fs.rmSync(lockPath, { recursive: true, force: true });
      } catch {
        // another process may be reclaiming
      }
      if (!tryCreate()) return { acquired: false, owner: readOwner(lockPath) };
    } else {
      return { acquired: false, owner: readOwner(lockPath) };
    }
  }
  return {
    acquired: true,
    lockPath,
    release() {
      try {
        fs.rmSync(lockPath, { recursive: true, force: true });
      } catch {
        // best effort
      }
    },
  };
}
