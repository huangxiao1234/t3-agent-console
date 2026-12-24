import fs from "node:fs";
import path from "node:path";

export function resolveWorkspacePath(workspaceRoot, inputPath) {
  if (typeof inputPath !== "string" || !inputPath.trim()) return null;
  const root = path.resolve(workspaceRoot);
  const abs = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(root, inputPath);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

export function snapshotOutputs(workspaceRoot, step) {
  if (step.output_policy !== "strict") return undefined;
  return Object.fromEntries((step.outputs || []).map((rel) => {
    const file = resolveWorkspacePath(workspaceRoot, rel);
    const stat = file && fs.statSync(file, { throwIfNoEntry: false });
    return [rel, stat ? fingerprint(stat) : null];
  }));
}

export function validateOutputs({ workspaceRoot, step, artifact, startedAtMs, baseline }) {
  const outputList = step.outputs || [];
  const strict = step.output_policy === "strict";
  const effectiveStartedAtMs = Number.isFinite(startedAtMs)
    ? startedAtMs
    : step.started_at
      ? Date.parse(step.started_at)
      : Date.now();
  const missing = [];
  const checkOutput = (rel) => {
    const abs = resolveWorkspacePath(workspaceRoot, rel);
    if (!abs) {
      missing.push(`${rel}（越出工作区）`);
      return;
    }
    if (!fs.existsSync(abs)) {
      missing.push(rel);
      return;
    }
    if (!strict) return;
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      missing.push(rel);
      return;
    }
    if (!stat.isFile()) {
      missing.push(`${rel}（不是普通文件）`);
      return;
    }
    if (stat.size <= 0) {
      missing.push(`${rel}（空文件）`);
      return;
    }
    if (baseline?.[rel] === fingerprint(stat) || stat.mtimeMs + 1000 < effectiveStartedAtMs) {
      missing.push(`${rel}（非本次生成/过期）`);
    }
  };
  for (const rel of outputList) checkOutput(rel);
  if (artifact !== "NONE") checkOutput(artifact);
  return { missing, strict };
}
