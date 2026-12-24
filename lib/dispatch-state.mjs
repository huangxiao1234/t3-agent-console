import fs from "node:fs";
import path from "node:path";
import { readJson, writeJsonAtomic } from "./workspace.mjs";

export const DISPATCH_STATUS = {
  SENDING: "sending",
  SENT: "sent",
  FAILED: "failed",
  FINISHED: "finished",
};

function readOptionalJson(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return readJson(file, path.basename(file));
  } catch {
    return null;
  }
}

export function dispatchFilePath(taskDir, stepId) {
  return path.join(taskDir, `dispatch-${stepId}.json`);
}

export function readDispatch(taskDir, stepId) {
  const data = readOptionalJson(dispatchFilePath(taskDir, stepId));
  return data && typeof data === "object" ? data : null;
}

export function writeDispatch(taskDir, stepId, record) {
  writeJsonAtomic(dispatchFilePath(taskDir, stepId), record);
  return record;
}

export function markDispatch(taskDir, stepId, patch) {
  const current = readDispatch(taskDir, stepId) || {};
  const next = { ...current, ...patch };
  writeDispatch(taskDir, stepId, next);
  return next;
}

export function approvalResumeFilePath(taskDir) {
  return path.join(taskDir, "approval-resume.json");
}

export function readApprovalResume(taskDir) {
  const data = readOptionalJson(approvalResumeFilePath(taskDir));
  return data && typeof data === "object" ? data : null;
}

export function writeApprovalResume(taskDir, record) {
  writeJsonAtomic(approvalResumeFilePath(taskDir), record);
  return record;
}

export function clearApprovalResume(taskDir) {
  try {
    fs.rmSync(approvalResumeFilePath(taskDir), { force: true });
  } catch {
    // best effort
  }
}

export function extractReadItems(readResult) {
  if (Array.isArray(readResult?.items)) return readResult.items;
  if (Array.isArray(readResult?.raw?.items)) return readResult.raw.items;
  if (Array.isArray(readResult?.raw?.raw?.items)) return readResult.raw.raw.items;
  return [];
}

export function maxMessagePosition(readResult) {
  let max = null;
  for (const item of extractReadItems(readResult)) {
    const position = Number(item?.position);
    if (Number.isFinite(position) && (max === null || position > max)) max = position;
  }
  return max;
}

/**
 * Verify that a RUNNING step resumed by the runner can still be attributed to
 * this task, attempt and employee thread. Any uncertainty must stop automatic
 * completion instead of accepting a possibly unrelated assistant reply.
 */
export function checkResumeOwnership({ taskId, taskDir, step, registryEntry }) {
  const expectedAttempt = Number(step?.attempt) || 0;
  const dispatch = readDispatch(taskDir, step?.id);
  if (!dispatch) {
    return {
      ok: false,
      code: "NO_DISPATCH",
      reason: `步骤 ${step?.id} 处于 RUNNING（第 ${expectedAttempt} 次尝试），但找不到对应的派发记录，无法确认员工回传属于本次执行`,
    };
  }
  if (dispatch.task_id !== taskId || dispatch.step_id !== step?.id) {
    return {
      ok: false,
      code: "DISPATCH_MISMATCH",
      reason: `步骤 ${step?.id} 的派发记录属于任务 ${dispatch.task_id || "?"} 的步骤 ${dispatch.step_id || "?"}，不能用于当前任务`,
    };
  }
  if (Number(dispatch.attempt) !== expectedAttempt) {
    return {
      ok: false,
      code: "ATTEMPT_MISMATCH",
      reason: `步骤 ${step?.id} 当前是第 ${expectedAttempt} 次尝试，但派发记录对应第 ${dispatch.attempt} 次，无法确认回传归属`,
    };
  }
  // Replacing a plan can restart the attempt counter for the same step.
  // Check the persisted execution identity before any bridge operation.
  if (!step.dispatch_id || dispatch.dispatch_id !== step.dispatch_id || dispatch.employee !== step.employee) {
    return {
      ok: false,
      code: "DISPATCH_IDENTITY_MISMATCH",
      reason: `步骤 ${step.id} 的派发 ID 或员工与当前执行不匹配，请核对线程后重置步骤`,
    };
  }
  if (dispatch.status !== DISPATCH_STATUS.SENT && dispatch.status !== DISPATCH_STATUS.FINISHED) {
    return {
      ok: false,
      code: "DISPATCH_UNCONFIRMED",
      reason: `步骤 ${step?.id} 的派发状态为 ${dispatch.status || "unknown"}，无法确认员工是否已收到指令；请核对员工线程后重置步骤`,
    };
  }
  const entryStatus = registryEntry?.status || "";
  const threadId = registryEntry?.threadId || registryEntry?.thread_id || "";
  if (entryStatus !== "active" || !threadId) {
    return {
      ok: false,
      code: "NO_ACTIVE_THREAD",
      reason: `员工 ${step?.employee} 没有可用的 active 线程记录，无法确认原回传`,
    };
  }
  if (dispatch.thread_id !== threadId) {
    return {
      ok: false,
      code: "THREAD_CHANGED",
      reason: `员工 ${step?.employee} 的线程已更换（派发线程 ${dispatch.thread_id || "?"}，当前 ${threadId}），无法确认原回传`,
    };
  }
  const lastTaskId = registryEntry?.last_task_id || "";
  if (lastTaskId !== taskId) {
    return {
      ok: false,
      code: "EMPLOYEE_REASSIGNED",
      reason: lastTaskId
        ? `员工 ${step?.employee} 的线程最近用于任务 ${lastTaskId}，任务 ${taskId} 暂停期间可能已产生其他任务的回传，无法确认步骤 ${step?.id} 的归属`
        : `员工 ${step?.employee} 的注册表没有记录最近任务归属，无法确认步骤 ${step?.id} 的回传属于任务 ${taskId}`,
    };
  }
  return { ok: true, dispatch, threadId };
}
