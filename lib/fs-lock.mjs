import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const RUN_TTL = 24 * 60 * 60 * 1000;

function inspect(dir, ttl) {
  try {
    const name = fs.readdirSync(dir).find((n) => /^owner(?:-[a-f0-9-]+)?\.json$/.test(n));
    const file = name && path.join(dir, name);
    const stat = fs.statSync(name && name !== "owner.json" ? file : dir);
    let owner = null;
    try {
      if (file) owner = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    let stale = Date.now() - stat.mtimeMs > ttl;
    if (owner?.host === os.hostname() && Number.isInteger(owner.pid) && owner.pid > 0) {
      stale = false;
      try {
        process.kill(owner.pid, 0);
      } catch (error) {
        stale = error.code === "ESRCH";
      }
    }
    return { owner, file, stale };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Unlink only this generation. A successor's non-empty directory cannot be
// removed by a delayed release or another process reclaiming the old owner.
function removeGeneration(dir, file) {
  try {
    if (file) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function acquire(dir, label, ttl) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const current = inspect(dir, ttl);
  if (current && !current.stale) return { acquired: false, owner: current.owner };
  if (current) removeGeneration(dir, current.file);
  const leaseId = crypto.randomUUID();
  const owner = { leaseId, pid: process.pid, host: os.hostname(), createdAt: new Date().toISOString(), label };
  const staging = dir + "." + leaseId;
  const name = "owner-" + leaseId + ".json";
  fs.mkdirSync(staging);
  try {
    fs.writeFileSync(path.join(staging, name), JSON.stringify(owner), "utf8");
    // Publish the populated directory atomically, leaving no ownerless window.
    fs.renameSync(staging, dir);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code) && fs.existsSync(dir)) {
      return { acquired: false, owner: inspect(dir, ttl)?.owner };
    }
    throw error;
  }
  const file = path.join(dir, name);
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } catch {
      clearInterval(heartbeat);
    }
  }, Math.max(10, Math.min(60000, ttl / 3)));
  heartbeat.unref();
  let released = false;
  return {
    acquired: true, lockPath: dir, owner,
    release() {
      if (released) return;
      clearInterval(heartbeat);
      removeGeneration(dir, file);
      released = true;
    },
  };
}

export async function withFileLock(lockPath, fn, options = {}) {
  const deadline = Date.now() + (options.timeoutMs ?? 30000);
  const label = options.label || path.basename(lockPath);
  for (;;) {
    const lock = acquire(lockPath, label, options.staleMs ?? 3600000);
    if (lock.acquired) {
      try {
        return await fn();
      } finally {
        lock.release();
      }
    }
    if (Date.now() >= deadline) throw new Error(`等待工作区锁超时: ${label}`);
    await sleep(options.pollMs ?? 50);
  }
}

export function tryAcquireRunLease(workspaceRoot, taskId, options = {}) {
  return acquire(lockPathForRunLease(workspaceRoot, taskId), options.label || "run " + taskId,
    options.staleMs ?? RUN_TTL);
}

export function activeRunOwner(workspaceRoot, taskId) {
  const lock = inspect(lockPathForRunLease(workspaceRoot, taskId), RUN_TTL);
  return lock && !lock.stale ? lock.owner : null;
}
