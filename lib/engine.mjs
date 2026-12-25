import path from "node:path";
import { lockPathForTask, withFileLock } from "./fs-lock.mjs";
import {
  FlowError,
  flowBlock,
  flowCheckRegistry,
  flowFinish,
  flowInit,
  flowPlan,
  flowReady,
  flowRequestApproval,
  flowReset,
  flowResolveApproval,
  flowStart,
  flowStatus,
  flowValidate,
} from "./dag-state.mjs";

export class EngineError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "EngineError";
    this.code = details.code ?? null;
  }
}

/**
 * In-process pure-Node workflow state engine backed by lib/dag-state.mjs.
 * Eliminates Python subprocess overhead while keeping the exact STATE.json contract
 * and cross-process file lock guarantees shared with engine/agent_flow.py.
 */
export function createEngine() {
  async function withTask(workspaceRoot, taskDir, fn) {
    const taskId = taskDir ? path.basename(taskDir) : "";
    const run = () => {
      try {
        return fn();
      } catch (error) {
        if (error instanceof FlowError) throw new EngineError(error.message, { code: 2 });
        throw error;
      }
    };
    if (!taskId) return run();
    return withFileLock(lockPathForTask(workspaceRoot, taskId), run, {
      timeoutMs: 120000,
      label: `engine task ${taskId}`,
    });
  }

  return {
    init(workspaceRoot, { taskDir, taskId, request, planPath = "", maxRetries = 3 }) {
      return withTask(workspaceRoot, taskDir, () =>
        flowInit({
          taskDir,
          taskId,
          request,
          planPath,
          maxRetries: Number.isFinite(Number(maxRetries)) ? Number(maxRetries) : 3,
        }),
      );
    },
    plan(workspaceRoot, taskDir, planPath, replace = false) {
      return withTask(workspaceRoot, taskDir, () => flowPlan({ taskDir, planPath, replace }));
    },
    status(workspaceRoot, taskDir) {
      return withTask(workspaceRoot, taskDir, () => flowStatus({ taskDir }));
    },
    ready(workspaceRoot, taskDir) {
      return withTask(workspaceRoot, taskDir, () => flowReady({ taskDir }));
    },
    start(workspaceRoot, taskDir, step, dispatchId = "") {
      return withTask(workspaceRoot, taskDir, () => flowStart({ taskDir, step, dispatchId }));
    },
    finish(
      workspaceRoot,
      taskDir,
      { step, result, summary, artifacts = [], failureClass = "", dispatchId = "" },
    ) {
      return withTask(workspaceRoot, taskDir, () =>
        flowFinish({ taskDir, step, result, summary, artifacts, failureClass, dispatchId }),
      );
    },
    reset(workspaceRoot, taskDir, { step, resetDependents = false, resetRetries = false }) {
      return withTask(workspaceRoot, taskDir, () =>
        flowReset({ taskDir, step, resetDependents, resetRetries }),
      );
    },
    block(workspaceRoot, taskDir, { reason, step = "" }) {
      return withTask(workspaceRoot, taskDir, () => flowBlock({ taskDir, reason, step }));
    },
    requestApproval(workspaceRoot, taskDir, { step = "", reason }) {
      return withTask(workspaceRoot, taskDir, () => flowRequestApproval({ taskDir, step, reason }));
    },
    resolveApproval(workspaceRoot, taskDir, { decision, note = "" }) {
      return withTask(workspaceRoot, taskDir, () => flowResolveApproval({ taskDir, decision, note }));
    },
    validate(workspaceRoot, taskDir) {
      return withTask(workspaceRoot, taskDir, () => flowValidate({ taskDir }));
    },
    async checkRegistry(_workspaceRoot, registryPath) {
      try {
        return flowCheckRegistry({ registryPath });
      } catch (error) {
        if (error instanceof FlowError) throw new EngineError(error.message, { code: 2 });
        throw error;
      }
    },
  };
}
