import { execFileSync } from "node:child_process";

let cached = null;

function works(candidate) {
  try {
    execFileSync(candidate, ["--version"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a runnable Python interpreter for the current platform.
 * Priority: explicit PYTHON env, `python3`, then `python` (Windows often only has
 * the latter, while some Windows `python3` entries are unusable app aliases).
 */
export function resolvePython(env = process.env) {
  const explicit = String(env.PYTHON || "").trim();
  if (explicit) return explicit;
  if (cached) return cached;
  for (const candidate of ["python3", "python"]) {
    if (works(candidate)) {
      cached = candidate;
      return cached;
    }
  }
  cached = "python3";
  return cached;
}
