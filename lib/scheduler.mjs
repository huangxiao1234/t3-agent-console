import fs from "node:fs";
import path from "node:path";
import { appendEvent, readJson, taskDirOf, taskStatePath } from "./workspace.mjs";
import { lockPathForEmployee, withFileLock } from "./fs-lock.mjs";

export function clearParentWaitFile(taskDir) {
  try {
    fs.rmSync(path.join(taskDir, "parent-wait.json"), { force: true });
  } catch {
    // best effort
  }
}

export class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

export class AbortedError extends Error {
  constructor() {
    super("aborted");
    this.name = "AbortedError";
  }
}

function waitTick(ms, setWaiter) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setWaiter(null);
      resolve();
    };
    const timer = setTimeout(done, ms);
    setWaiter(done);
  });
}

export async function runLoop({ taskId, job, config, engine, getConfig, getBridge, runStepWorker, withTaskLock, onTaskNotify = null }) {
  const workspaceRoot = config.workspaceRoot;
  const taskDir = taskDirOf(workspaceRoot, taskId);
  const bridge = getBridge(config.mode);

  const notify = async (event, state) => {
    if (typeof onTaskNotify !== "function") return;
    try {
      await onTaskNotify({ event, taskId, workspaceRoot, taskDir, state, bridge });
    } catch (error) {
      try {
        appendEvent(workspaceRoot, taskId, "warn", `通知老板线程失败: ${error.message}`);
      } catch {
        // best effort
      }
    }
  };

  /** stepId -> { employee, promise } for in-flight steps. */
  const active = new Map();
  const blockedQueue = [];
  let fatalOutcome = null;
  let stopDispatch = false;
  let wakeWaiter = null;
  let parentPaused = false;
  let parentResumeAt = 0;
  let parentRetryCount = 0;

  const wakeLoop = () => {
    if (wakeWaiter) {
      const fn = wakeWaiter;
      wakeWaiter = null;
      fn();
    }
  };

  const settleActive = async () => {
    while (active.size) {
      const pending = [...active.values()].map((record) => record.promise);
      await Promise.allSettled(pending);
    }
  };

  const launch = (state, step, resume) => {
    if (active.has(step.id)) return;
    const record = { employee: step.employee, promise: null };
    const worker = (async () => {
      try {
        // Cross-process per-employee lease: a T3 employee thread can only handle
        // one turn at a time, even when multiple console processes share a workspace.
        return await withFileLock(
          lockPathForEmployee(workspaceRoot, step.employee),
          () =>
            runStepWorker({
              workspaceRoot,
              taskDir,
              taskId,
              state,
              step,
              bridge,
              job,
              resume,
            }),
          {
            timeoutMs: 60 * 60 * 1000,
            label: `employee ${step.employee}`,
          },
        );
      } catch (error) {
        if (error instanceof CancelledError) return { kind: "cancelled", stepId: step.id };
        if (error instanceof AbortedError) return { kind: "aborted", stepId: step.id };
        return { kind: "error", stepId: step.id, error };
      }
    })();
    record.promise = worker.then((outcome) => {
      active.delete(step.id);
      if (outcome.kind === "blocked") {
        blockedQueue.push(outcome);
        stopDispatch = true;
      } else if (outcome.kind === "parent_wait") {
        const retryMs = Math.max(50, Number(getConfig().parentRetryMs) || 10000);
        parentPaused = true;
        parentRetryCount += 1;
        parentResumeAt = Date.now() + retryMs;
        stopDispatch = true;
      } else if (outcome.kind === "fatal" || outcome.kind === "error") {
        fatalOutcome = outcome;
        stopDispatch = true;
      }
      wakeLoop();
      return outcome;
    });
    active.set(step.id, record);
  };

  async function handleFatal(outcome) {
    if (outcome.kind === "fatal") return; // timeout path already blocked step + task and logged
    if (outcome.kind !== "error") return;
    const message = outcome.error?.message || String(outcome.error);
    appendEvent(workspaceRoot, taskId, "error", `自动执行异常: ${message}`);
    try {
      const state = readJson(taskStatePath(workspaceRoot, taskId), "STATE.json");
      if (state.status === "RUNNING") {
        const running =
          (outcome.stepId && (state.steps || []).find((s) => s.id === outcome.stepId)) ||
          (state.steps || []).find((s) => s.status === "RUNNING");
        await withTaskLock(taskId, () =>
          engine.block(workspaceRoot, taskDir, {
            reason: `控制台自动化执行异常: ${message}`,
            step: running?.id || outcome.stepId || "",
          }),
        );
        appendEvent(workspaceRoot, taskId, "error", "任务已置为 BLOCKED；修复问题后可重置步骤并重新运行");
        await notify("BLOCKED", readJson(taskStatePath(workspaceRoot, taskId), "STATE.json"));
      }
    } catch {
      // best effort
    }
  }

  try {
    appendEvent(
      workspaceRoot,
      taskId,
      "info",
      `自动执行开始（模式：${config.mode === "mock" ? "本地演示模拟" : "T3 Code 真实线程"}）`,
    );
    for (let cycle = 0; cycle < 100000; cycle += 1) {
      if (job.cancelled) {
        appendEvent(workspaceRoot, taskId, "warn", "自动推进已停止（当前步骤保持原状态，可稍后继续）");
        job.aborted = true;
        await settleActive();
        return;
      }
      if (fatalOutcome) {
        const outcome = fatalOutcome;
        fatalOutcome = null;
        job.aborted = true;
        await handleFatal(outcome);
        await settleActive();
        return;
      }

      const state = readJson(taskStatePath(workspaceRoot, taskId), "STATE.json");
      if (state.status === "WAITING_APPROVAL") {
        appendEvent(workspaceRoot, taskId, "warn", "任务正在等待人工审批，自动推进暂停");
        if (active.size) {
          job.aborted = true;
          await settleActive();
        }
        await notify("WAITING_APPROVAL", state);
        return;
      }
      if (state.status === "DONE") {
        clearParentWaitFile(taskDir);
        appendEvent(workspaceRoot, taskId, "success", "任务已完成（DONE）");
        if (active.size) {
          job.aborted = true;
          await settleActive();
        }
        await notify("DONE", state);
        return;
      }
      if (state.status === "BLOCKED") {
        appendEvent(
          workspaceRoot,
          taskId,
          "error",
          `任务处于 BLOCKED：${state.last_error || "需要人工处理"}`,
        );
        if (active.size) {
          job.aborted = true;
          await settleActive();
        }
        await notify("BLOCKED", state);
        return;
      }
      if (state.status === "INIT") {
        throw new Error("任务尚未应用计划，请先创建/更新计划");
      }

      // Parent T3 run became inactive (parent_not_active). Instead of blocking the
      // task, pause dispatch and retry when the parent thread owns an active run
      // again (e.g. after the user sends any new message in the parent thread).
      if (parentPaused) {
        if (active.size > 0) {
          await waitTick(1000, (fn) => {
            wakeWaiter = fn;
          });
          continue;
        }
        const nowMs = Date.now();
        if (nowMs < parentResumeAt) {
          await waitTick(Math.min(1000, Math.max(50, parentResumeAt - nowMs)), (fn) => {
            wakeWaiter = fn;
          });
          continue;
        }
        parentPaused = false;
        stopDispatch = false;
        if (parentRetryCount === 1 || parentRetryCount % 6 === 0) {
          appendEvent(
            workspaceRoot,
            taskId,
            "info",
            `T3 父线程上下文重试恢复（第 ${parentRetryCount} 次）；若父线程已重新活跃将自动继续`,
            { parentRetryCount },
          );
        }
      }

      // Resume any RUNNING steps that are not already being awaited by this loop
      // (e.g. console restart or stop/resume). Multiple steps can be resumed together.
      // Skip this while a blocked step is waiting for approval, otherwise that RUNNING
      // step would be re-attached in a tight loop instead of requesting approval.
      if (!stopDispatch) {
        for (const step of (state.steps || []).filter((s) => s.status === "RUNNING")) {
          if (!active.has(step.id)) launch(state, step, true);
        }
      }

      if (!stopDispatch && state.status === "RUNNING") {
        const readyRes = await withTaskLock(taskId, () => engine.ready(workspaceRoot, taskDir));
        const busyEmployees = new Set();
        for (const s of state.steps || []) {
          if (s.status === "RUNNING") busyEmployees.add(s.employee);
        }
        for (const record of active.values()) busyEmployees.add(record.employee);
        for (const step of readyRes.ready || []) {
          if (active.has(step.id)) continue;
          // Same employee thread can only handle one step at a time; different
          // employees are dispatched concurrently.
          if (busyEmployees.has(step.employee)) continue;
          busyEmployees.add(step.employee);
          launch(state, step, false);
        }
      }

      if (active.size === 0) {
        if (fatalOutcome || parentPaused) continue;
        if (blockedQueue.length && state.status === "RUNNING") {
          const first = blockedQueue.shift();
          try {
            await withTaskLock(taskId, () =>
              engine.requestApproval(workspaceRoot, taskDir, {
                step: first.stepId,
                reason: first.reason,
              }),
            );
            appendEvent(
              workspaceRoot,
              taskId,
              "warn",
              "任务进入 WAITING_APPROVAL，等待用户在控制台批准或拒绝",
              { stepId: first.stepId, reason: first.summary || first.reason },
            );
            if (blockedQueue.length) {
              appendEvent(
                workspaceRoot,
                taskId,
                "warn",
                `另有 ${blockedQueue.length} 个步骤返回 BLOCKED，将在当前审批处理后恢复时继续等待`,
              );
            }
          } catch (error) {
            fatalOutcome = { kind: "error", error };
            continue;
          }
          continue;
        }
        const fresh = readJson(taskStatePath(workspaceRoot, taskId), "STATE.json");
        if (fresh.status === "DONE" || fresh.status === "WAITING_APPROVAL" || fresh.status === "BLOCKED") {
          continue;
        }
        // A worker may have finished between `engine.ready()` above and this check
        // (e.g. the last active worker completed and unlocked the next dependent step).
        // Re-check ready steps against the fresh state before declaring the run idle.
        const readyAgain = await withTaskLock(taskId, () => engine.ready(workspaceRoot, taskDir));
        if (Array.isArray(readyAgain.ready) && readyAgain.ready.length > 0) continue;
        appendEvent(
          workspaceRoot,
          taskId,
          "warn",
          "当前没有 ready 步骤，停止自动推进；请检查依赖、审批或状态",
        );
        return;
      }

      await waitTick(1000, (fn) => {
        wakeWaiter = fn;
      });
    }
    appendEvent(workspaceRoot, taskId, "warn", "达到最大自动推进轮数，已暂停；请检查任务状态");
  } catch (error) {
    if (error instanceof CancelledError) {
      appendEvent(workspaceRoot, taskId, "warn", "自动推进已停止（当前步骤保持原状态，可稍后继续）");
      job.aborted = true;
      await settleActive();
      return;
    }
    appendEvent(workspaceRoot, taskId, "error", `自动执行异常: ${error.message}`);
    job.aborted = true;
    try {
      const state = readJson(taskStatePath(workspaceRoot, taskId), "STATE.json");
      if (state.status === "RUNNING") {
        const running = (state.steps || []).find((s) => s.status === "RUNNING");
        await withTaskLock(taskId, () =>
          engine.block(workspaceRoot, taskDir, {
            reason: `控制台自动化执行异常: ${error.message}`,
            step: running?.id || "",
          }),
        );
        appendEvent(workspaceRoot, taskId, "error", "任务已置为 BLOCKED；修复问题后可重置步骤并重新运行");
        await notify("BLOCKED", readJson(taskStatePath(workspaceRoot, taskId), "STATE.json"));
      }
    } catch {
      // best effort
    }
    await settleActive();
  }
}
