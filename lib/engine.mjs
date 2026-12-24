import { spawn } from "node:child_process";
import path from "node:path";
import { CONSOLE_ROOT } from "./workspace.mjs";
import { lockPathForTask, withFileLock } from "./fs-lock.mjs";
import { resolvePython } from "./python.mjs";

export class EngineError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "EngineError";
    this.code = details.code ?? null;
    this.stdout = details.stdout ?? "";
    this.stderr = details.stderr ?? "";
  }
}

export function createEngine(options = {}) {
  const python = options.python || resolvePython();
  const script = options.script || path.join(CONSOLE_ROOT, "engine", "agent_flow.py");

  function spawnEngine(workspaceRoot, args, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const child = spawn(python, [script, ...args], {
        cwd: workspaceRoot,
        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1",
          PYTHONUTF8: "1",
          PYTHONIOENCODING: "utf-8",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(new EngineError(`无法启动工作流引擎: ${error.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(new EngineError("工作流引擎执行超时", { code, stdout, stderr }));
          return;
        }
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  }

  async function runRaw(workspaceRoot, args, timeoutMs = 30000) {
    const taskDirIndex = args.indexOf("--task-dir");
    const taskId =
      taskDirIndex >= 0 && args[taskDirIndex + 1] ? path.basename(args[taskDirIndex + 1]) : "";
    if (!taskId) return spawnEngine(workspaceRoot, args, timeoutMs);
    return withFileLock(
      lockPathForTask(workspaceRoot, taskId),
      () => spawnEngine(workspaceRoot, args, timeoutMs),
      { timeoutMs: Math.max(120000, timeoutMs + 30000), label: `engine task ${taskId}` },
    );
  }

  async function runJson(workspaceRoot, taskArgs) {
    const args = [...taskArgs, "--json"];
    const res = await runRaw(workspaceRoot, args);
    let data = null;
    if (res.stdout.trim()) {
      try {
        data = JSON.parse(res.stdout);
      } catch {
        data = null;
      }
    }
    if (res.code !== 0) {
      const msg =
        (data && Array.isArray(data.errors) && data.errors.join("; ")) ||
        res.stderr.trim() ||
        res.stdout.trim() ||
        `engine exited with code ${res.code}`;
      throw new EngineError(msg.replace(/^ERROR:\s*/i, ""), {
        code: res.code,
        stdout: res.stdout,
        stderr: res.stderr,
      });
    }
    return data;
  }

  return {
    runRaw,
    runJson,
    init(workspaceRoot, { taskDir, taskId, request, planPath, maxRetries = 3 }) {
      const args = ["init", "--task-dir", taskDir, "--task-id", taskId, "--request", request];
      if (Number.isFinite(Number(maxRetries))) args.push("--max-retries", String(Number(maxRetries)));
      if (planPath) args.push("--plan", planPath);
      return runJson(workspaceRoot, args);
    },
    plan(workspaceRoot, taskDir, planPath, replace = false) {
      const args = ["plan", "--task-dir", taskDir, "--plan", planPath];
      if (replace) args.push("--replace");
      return runJson(workspaceRoot, args);
    },
    status(workspaceRoot, taskDir) {
      return runJson(workspaceRoot, ["status", "--task-dir", taskDir]);
    },
    ready(workspaceRoot, taskDir) {
      return runJson(workspaceRoot, ["ready", "--task-dir", taskDir]);
    },
    start(workspaceRoot, taskDir, step, dispatchId = "") {
      const args = ["start", "--task-dir", taskDir, "--step", step];
      if (dispatchId) args.push("--dispatch-id", dispatchId);
      return runJson(workspaceRoot, args);
    },
    finish(
      workspaceRoot,
      taskDir,
      { step, result, summary, artifacts = [], failureClass = "", dispatchId = "" },
    ) {
      const args = [
        "finish",
        "--task-dir",
        taskDir,
        "--step",
        step,
        "--result",
        result,
        "--summary",
        summary,
      ];
      for (const artifact of artifacts) {
        if (artifact) args.push("--artifact", artifact);
      }
      if (failureClass) args.push("--failure-class", failureClass);
      if (dispatchId) args.push("--dispatch-id", dispatchId);
      return runJson(workspaceRoot, args);
    },
    reset(workspaceRoot, taskDir, { step, resetDependents = false, resetRetries = false }) {
      const args = ["reset", "--task-dir", taskDir, "--step", step];
      if (resetDependents) args.push("--reset-dependents");
      if (resetRetries) args.push("--reset-retries");
      return runJson(workspaceRoot, args);
    },
    block(workspaceRoot, taskDir, { reason, step = "" }) {
      const args = ["block", "--task-dir", taskDir, "--reason", reason];
      if (step) args.push("--step", step);
      return runJson(workspaceRoot, args);
    },
    requestApproval(workspaceRoot, taskDir, { step = "", reason }) {
      const args = ["request-approval", "--task-dir", taskDir, "--reason", reason];
      if (step) args.push("--step", step);
      return runJson(workspaceRoot, args);
    },
    resolveApproval(workspaceRoot, taskDir, { decision, note = "" }) {
      const args = ["resolve-approval", "--task-dir", taskDir, "--decision", decision];
      if (note) args.push("--note", note);
      return runJson(workspaceRoot, args);
    },
    validate(workspaceRoot, taskDir) {
      return runJson(workspaceRoot, ["validate", "--task-dir", taskDir]);
    },
    checkRegistry(workspaceRoot, registryPath) {
      return runJson(workspaceRoot, ["check-registry", "--registry", registryPath]);
    },
  };
}
