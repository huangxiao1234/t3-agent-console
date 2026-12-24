import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  appendEvent,
  ensureRegistryInitialized,
  nowIso,
  readJson,
  saveRegistry,
  taskDirOf,
  taskStatePath,
  writeJsonAtomic,
} from "./workspace.mjs";
import { lockPathForEmployee, lockPathForRegistry, tryAcquireRunLease, withFileLock } from "./fs-lock.mjs";
import { buildStepPrompt, isParentInactiveError } from "./t3-bridge.mjs";
import { resolveContextPolicy } from "./context-policy.mjs";
import {
  DISPATCH_STATUS,
  clearApprovalResume,
  checkResumeOwnership,
  markDispatch,
  maxMessagePosition,
  readApprovalResume,
  writeApprovalResume,
  writeDispatch,
} from "./dispatch-state.mjs";
import {
  employeeInboxRelativePath,
  formatEmployeeMemoryForPrompt,
  formatTaskCheckpoint,
  recordEmployeeExperience,
} from "./employee-memory.mjs";
import { searchKnowledge } from "./knowledge-context.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildApprovalResumeMessage({ note, taskId, stepId }) {
  return [
    `用户已批准审批请求（备注：${note || "同意继续"}）。`,
    `请继续完成当前步骤 ${stepId}（task_id: ${taskId}），遵守你的角色规范与步骤输出/验收要求。`,
    "结束时仍严格回复四行协议：STATUS / ARTIFACT / SUMMARY / NEXT_ACTION（总长度 ≤200 字）。",
  ].join("\n");
}

function clearParentWaitFile(taskDir) {
  try {
    fs.rmSync(path.join(taskDir, "parent-wait.json"), { force: true });
  } catch {
    // best effort
  }
}

function resolveWorkspacePath(workspaceRoot, inputPath) {
  if (typeof inputPath !== "string" || !inputPath.trim()) return null;
  const root = path.resolve(workspaceRoot);
  const abs = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(root, inputPath);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

class AbortedError extends Error {
  constructor() {
    super("aborted");
    this.name = "AbortedError";
  }
}

export function createTaskRunner({ engine, getConfig, getBridge }) {
  const jobs = new Map();
  const taskLocks = new Map();
  let registryChain = Promise.resolve();

  function withTaskLock(taskId, fn) {
    const prev = taskLocks.get(taskId) || Promise.resolve();
    const result = prev.then(fn, fn);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    taskLocks.set(taskId, tail);
    tail.then(() => {
      if (taskLocks.get(taskId) === tail) taskLocks.delete(taskId);
    });
    return result;
  }

  function withRegistryLock(workspaceRoot, fn) {
    const run = () =>
      withFileLock(lockPathForRegistry(workspaceRoot), fn, {
        timeoutMs: 30000,
        label: "employee registry",
      });
    const result = registryChain.then(run, run);
    registryChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function isRunning(taskId) {
    return jobs.has(taskId);
  }

  function listRunning() {
    return [...jobs.keys()];
  }

  function waitForIdle(taskId) {
    const job = jobs.get(taskId);
    return job ? job.promise : Promise.resolve();
  }

  function stop(taskId) {
    const job = jobs.get(taskId);
    if (!job) return false;
    job.cancelled = true;
    try {
      const config = getConfig();
      appendEvent(config.workspaceRoot, taskId, "warn", "收到停止自动推进请求；当前等待结束后暂停");
    } catch {
      // ignore
    }
    return true;
  }

  function start(taskId) {
    if (jobs.has(taskId)) {
      return { started: false, alreadyRunning: true, owner: null };
    }
    let config;
    try {
      config = getConfig();
    } catch (error) {
      throw error;
    }
    const lease = tryAcquireRunLease(config.workspaceRoot, taskId);
    if (!lease.acquired) {
      return { started: false, alreadyRunning: true, owner: lease.owner || null };
    }
    const job = { cancelled: false, aborted: false, startedAt: nowIso(), lease };
    jobs.set(taskId, job);
    job.promise = runLoop(taskId, job).finally(() => {
      try {
        job.lease?.release();
      } catch {
        // best effort
      }
      if (jobs.get(taskId) === job) jobs.delete(taskId);
    });
    return { started: true, alreadyRunning: false };
  }

  function normalizeEntry(entry, employeeId, planEmployee) {
    if (!entry.role) entry.role = planEmployee?.name || employeeId;
    if (!entry.role_file) {
      entry.role_file = planEmployee?.role_file || `.agents/roles/${employeeId}.md`;
    }
    if (!entry.threadId && entry.thread_id) entry.threadId = entry.thread_id;
    for (const key of ["threadId", "link", "created_at", "last_used_at", "last_task_id"]) {
      if (entry[key] === undefined) entry[key] = null;
    }
    if (!entry.status) entry.status = entry.threadId ? "active" : "uninitialized";
    return entry;
  }

  function ensureEmployee(registry, employeeId, planEmployee, workspaceRoot, roleFileOverride = "") {
    let entry = registry.employees[employeeId];
    if (!entry || typeof entry !== "object") {
      entry = {
        role: planEmployee?.name || employeeId,
        role_file: roleFileOverride || planEmployee?.role_file || `.agents/roles/${employeeId}.md`,
        threadId: null,
        link: null,
        status: "uninitialized",
        created_at: null,
        last_used_at: null,
        last_task_id: null,
      };
      registry.employees[employeeId] = entry;
    }
    normalizeEntry(entry, employeeId, planEmployee);
    const effectiveRoleFile = roleFileOverride || planEmployee?.role_file || entry.role_file;
    const roleFilePath = path.isAbsolute(effectiveRoleFile)
      ? effectiveRoleFile
      : path.resolve(workspaceRoot, effectiveRoleFile);
    if (!fs.existsSync(roleFilePath)) {
      throw new Error(
        `角色规范文件不存在: ${effectiveRoleFile}（员工 ${employeeId}）。请先初始化示例角色或在计划/步骤中提供有效 role_file`,
      );
    }
    return { entry, effectiveRoleFile };
  }

  async function getEmployeeSnapshot(workspaceRoot, employeeId, planEmployee, roleFileOverride = "") {
    return withRegistryLock(workspaceRoot, () => {
      const registry = ensureRegistryInitialized(workspaceRoot);
      const { entry, effectiveRoleFile } = ensureEmployee(
        registry,
        employeeId,
        planEmployee,
        workspaceRoot,
        roleFileOverride,
      );
      return {
        role: entry.role || planEmployee?.name || employeeId,
        role_file: entry.role_file,
        effective_role_file: effectiveRoleFile,
        status: entry.status,
        threadId: entry.threadId || "",
        link: entry.link || null,
        last_task_id: entry.last_task_id || null,
        created_at: entry.created_at || null,
      };
    });
  }

  async function updateEmployeeAfterDispatch(
    workspaceRoot,
    taskId,
    employeeId,
    planEmployee,
    { threadId, link = null, roleFile, role, created },
  ) {
    return withRegistryLock(workspaceRoot, () => {
      const registry = ensureRegistryInitialized(workspaceRoot);
      const { entry } = ensureEmployee(registry, employeeId, planEmployee, workspaceRoot, roleFile || "");
      const now = nowIso();
      if (created) {
        entry.role = role || planEmployee?.name || entry.role;
        entry.role_file = roleFile || entry.role_file;
      } else if (!entry.role) {
        entry.role = role || planEmployee?.name || employeeId;
      }
      entry.threadId = threadId;
      if (created && link) entry.link = link;
      entry.status = "active";
      if (created) entry.created_at = entry.created_at || now;
      entry.last_used_at = now;
      entry.last_task_id = taskId;
      saveRegistry(workspaceRoot, registry);
      return entry;
    });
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

  async function runLoop(taskId, job) {
    const config = getConfig();
    const workspaceRoot = config.workspaceRoot;
    const taskDir = taskDirOf(workspaceRoot, taskId);
    const bridge = getBridge(config.mode);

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
          return;
        }
        if (state.status === "DONE") {
          clearParentWaitFile(taskDir);
          appendEvent(workspaceRoot, taskId, "success", "任务已完成（DONE）");
          if (active.size) {
            job.aborted = true;
            await settleActive();
          }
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
        }
      } catch {
        // best effort
      }
      await settleActive();
    }
  }

  async function runStepWorker({ workspaceRoot, taskDir, taskId, state, step, bridge, job, resume }) {
    if (job.cancelled) return { kind: "cancelled", stepId: step.id };
    if (job.aborted) return { kind: "aborted", stepId: step.id };
    const config = getConfig();
    const employeeId = step.employee;
    const planEmployee = state.plan_employees?.[employeeId] || {};

    if (resume) {
      const snapshot = await withRegistryLock(workspaceRoot, () => {
        const registry = ensureRegistryInitialized(workspaceRoot);
        const entry = registry.employees[employeeId];
        if (!entry || typeof entry !== "object") return null;
        normalizeEntry(entry, employeeId, planEmployee);
        return {
          role: entry.role || planEmployee.name || employeeId,
          role_file: entry.role_file || planEmployee.role_file || `.agents/roles/${employeeId}.md`,
          status: entry.status || "uninitialized",
          threadId: entry.threadId || entry.thread_id || "",
          link: entry.link || null,
          last_task_id: entry.last_task_id || "",
        };
      });
      if (!snapshot) {
        throw new Error(
          `步骤 ${step.id} 处于 RUNNING，但员工 ${employeeId} 没有注册表记录，无法确认原回传归属`,
        );
      }
      const ownership = checkResumeOwnership({
        taskId,
        taskDir,
        step,
        registryEntry: snapshot,
      });
      if (!ownership.ok) {
        appendEvent(
          workspaceRoot,
          taskId,
          "error",
          `恢复步骤 ${step.id} 前核对失败：${ownership.reason}`,
          { stepId: step.id, employeeId, code: ownership.code || null },
        );
        throw new Error(`恢复步骤 ${step.id} 前核对失败：${ownership.reason}`);
      }
      const threadId = snapshot.threadId;
      const employeeName = planEmployee.name || snapshot.role || employeeId;
      appendEvent(
        workspaceRoot,
        taskId,
        "info",
        `检测到运行中的步骤 ${step.id}，已核对派发记录与员工归属，继续等待员工 ${employeeId} 回传`,
        {
          stepId: step.id,
          employeeId,
          threadId,
          attempt: step.attempt,
          dispatchId: ownership.dispatch.dispatch_id || null,
        },
      );

      const approvalResume = readApprovalResume(taskDir);
      if (approvalResume && approvalResume.step_id === step.id) {
        if (
          approvalResume.task_id !== taskId ||
          String(approvalResume.employee || "") !== employeeId ||
          Number(approvalResume.attempt) !== Number(step.attempt)
        ) {
          throw new Error(
            `步骤 ${step.id} 的审批恢复记录与当前任务/尝试不匹配，无法确认待发送动作；请核对员工线程后重置步骤`,
          );
        }
        const status = String(approvalResume.status || "");
        if (status === "sending") {
          throw new Error(
            `步骤 ${step.id} 的审批恢复指令发送状态未确认（sending），禁止直接重发；请核对员工线程后重置步骤`,
          );
        }
        if (status === "pending") {
          const sendingRecord = {
            ...approvalResume,
            status: "sending",
            dispatch_id: ownership.dispatch.dispatch_id || approvalResume.dispatch_id || null,
            thread_id: threadId,
            send_started_at: nowIso(),
            last_error: null,
          };
          writeApprovalResume(taskDir, sendingRecord);
          try {
            await bridge.send({
              threadId,
              message: buildApprovalResumeMessage({
                note: approvalResume.note || "",
                taskId,
                stepId: step.id,
              }),
              freshContext: false,
            });
            writeApprovalResume(taskDir, {
              ...sendingRecord,
              status: "sent",
              sent_at: nowIso(),
            });
            try {
              await updateEmployeeAfterDispatch(workspaceRoot, taskId, employeeId, planEmployee, {
                threadId,
                roleFile: snapshot.role_file,
                role: employeeName,
                created: false,
              });
            } catch (error) {
              appendEvent(
                workspaceRoot,
                taskId,
                "warn",
                `审批恢复指令已送达，但更新员工注册表失败: ${error.message}`,
                { stepId: step.id, employeeId, threadId },
              );
            }
            appendEvent(
              workspaceRoot,
              taskId,
              "info",
              `已向员工 ${step.employee} 发送审批通过后的恢复指令`,
              {
                stepId: step.id,
                employeeId,
                threadId,
                approvalDecisionId: approvalResume.decision_id || null,
                dispatchId: ownership.dispatch.dispatch_id || null,
              },
            );
          } catch (error) {
            if (isParentInactiveError(error)) {
              writeApprovalResume(taskDir, {
                ...sendingRecord,
                status: "pending",
                last_error: error.message,
                updated_at: nowIso(),
              });
              try {
                writeJsonAtomic(path.join(taskDir, "parent-wait.json"), {
                  task_id: taskId,
                  step_id: step.id,
                  employee_id: employeeId,
                  thread_id: threadId,
                  stage: "approval",
                  reason: error.message,
                  since: approvalResume.approved_at || nowIso(),
                  attempts: 1,
                  updated_at: nowIso(),
                });
              } catch {
                // best effort visibility only
              }
              appendEvent(
                workspaceRoot,
                taskId,
                "warn",
                `T3 父线程上下文不活跃（parent_not_active），步骤 ${step.id} 的审批恢复指令暂未送达，将在父线程恢复后自动重试`,
                { stepId: step.id, employeeId, threadId, stage: "approval" },
              );
              return { kind: "parent_wait", stepId: step.id, employeeId, errorMessage: error.message };
            }
            writeApprovalResume(taskDir, {
              ...sendingRecord,
              status: "pending",
              last_error: error.message,
              updated_at: nowIso(),
            });
            appendEvent(
              workspaceRoot,
              taskId,
              "error",
              `发送步骤 ${step.id} 的审批恢复指令失败: ${error.message}`,
              { stepId: step.id, employeeId, threadId },
            );
            throw error;
          }
        }
      }

      return awaitAndFinish({
        config,
        workspaceRoot,
        taskDir,
        taskId,
        step,
        bridge,
        job,
        employeeId,
        employeeName,
        threadId,
        dispatch: ownership.dispatch,
        startedAtMs: step.started_at ? Date.parse(step.started_at) : null,
      });
    }

    const snapshot = await getEmployeeSnapshot(
      workspaceRoot,
      employeeId,
      planEmployee,
      step.role_file || "",
    );
    const roleFile = snapshot.effective_role_file || snapshot.role_file;
    const employeeName = planEmployee.name || snapshot.role || employeeId;
    const policy = resolveContextPolicy({ step, snapshot, taskId });
    const contextMode = policy.mode;
    const freshContext = policy.freshContext;
    const experienceInbox = employeeInboxRelativePath(employeeId, taskId, step.id);
    const useLongTermContext = contextMode !== "resume";
    const employeeMemory = useLongTermContext
      ? formatEmployeeMemoryForPrompt(workspaceRoot, employeeId, {
          excludeMock: !bridge.isMock,
        })
      : "";
    const knowledgeQuery = [
      state.request,
      step.title,
      step.instructions,
      planEmployee.name || employeeName,
    ]
      .filter(Boolean)
      .join("\n");
    const knowledgeContext = useLongTermContext
      ? searchKnowledge(workspaceRoot, knowledgeQuery, { limit: 3, maxChars: 2400 }).text
      : "";
    const taskCheckpoint =
      contextMode === "checkpoint" ? formatTaskCheckpoint(state, step, { maxChars: 2000 }) : "";
    const dispatchId = randomUUID();
    const prompt = buildStepPrompt({
      taskId,
      workspaceRoot,
      state,
      step,
      employeeId,
      employeeName,
      roleFile,
      planEmployee,
      contextMode,
      employeeMemory,
      knowledgeContext,
      taskCheckpoint,
      experienceInbox,
      dispatchId,
    });

    const staleApprovalResume = readApprovalResume(taskDir);
    if (staleApprovalResume && staleApprovalResume.step_id === step.id) {
      clearApprovalResume(taskDir);
    }
    const startedAtMs = Date.now();
    const started = await withTaskLock(taskId, () =>
      engine.start(workspaceRoot, taskDir, step.id, dispatchId),
    );
    const executedStep = { ...step, attempt: started.attempt, dispatch_id: dispatchId };
    appendEvent(
      workspaceRoot,
      taskId,
      "info",
      `开始步骤 ${step.id}（员工 ${employeeId}，第 ${started.attempt} 次尝试，上下文模式=${contextMode}）`,
      {
        stepId: step.id,
        employeeId,
        attempt: started.attempt,
        contextMode,
        dispatchId,
        roleFile,
        promptChars: prompt.length,
        employeeMemoryChars: employeeMemory.length,
        knowledgeChars: knowledgeContext.length,
        checkpointChars: taskCheckpoint.length,
      },
    );

    let threadId = "";
    let dispatchRecord = null;
    let sent = false;
    try {
      if (snapshot.status === "active" && snapshot.threadId) {
        threadId = snapshot.threadId;
        let baselinePosition = null;
        try {
          const before = await bridge.read({ threadId });
          baselinePosition = maxMessagePosition(before);
        } catch (error) {
          if (isParentInactiveError(error)) throw error;
          // Baseline is best-effort; ownership checks still gate resume.
        }
        dispatchRecord = writeDispatch(taskDir, step.id, {
          dispatch_id: dispatchId,
          task_id: taskId,
          step_id: step.id,
          employee: employeeId,
          attempt: started.attempt,
          plan_version: state.plan_version ?? null,
          mode: bridge.isMock ? "mock" : "t3",
          status: DISPATCH_STATUS.SENDING,
          thread_id: threadId,
          baseline_position: baselinePosition,
          created_at: nowIso(),
        });
        await bridge.send({ threadId, message: prompt, freshContext });
        sent = true;
        dispatchRecord = markDispatch(taskDir, step.id, {
          status: DISPATCH_STATUS.SENT,
          sent_at: nowIso(),
        });
        await updateEmployeeAfterDispatch(workspaceRoot, taskId, employeeId, planEmployee, {
          threadId,
          roleFile,
          role: employeeName,
          created: false,
        });
        appendEvent(
          workspaceRoot,
          taskId,
          "info",
          `复用员工线程 ${employeeId}${freshContext ? "（freshContext=true）" : "（freshContext=false）"}，上下文模式=${contextMode}`,
          {
            stepId: step.id,
            employeeId,
            threadId,
            link: snapshot.link,
            freshContext,
            contextMode,
            dispatchId,
            employeeMemoryInjected: Boolean(employeeMemory),
            knowledgeInjected: Boolean(knowledgeContext),
            checkpointInjected: Boolean(taskCheckpoint),
          },
        );
      } else {
        const title = `员工-${employeeId}（${employeeName}）`;
        const launched = await bridge.launch({ title, message: prompt });
        if (!launched.threadId) throw new Error("t3_thread_launch 未返回 threadId");
        threadId = launched.threadId;
        sent = true;
        const link = launched.link || snapshot.link || null;
        dispatchRecord = writeDispatch(taskDir, step.id, {
          dispatch_id: dispatchId,
          task_id: taskId,
          step_id: step.id,
          employee: employeeId,
          attempt: started.attempt,
          plan_version: state.plan_version ?? null,
          mode: bridge.isMock ? "mock" : "t3",
          status: DISPATCH_STATUS.SENT,
          thread_id: threadId,
          baseline_position: null,
          run_id: launched.runId || null,
          created_at: nowIso(),
          sent_at: nowIso(),
        });
        await updateEmployeeAfterDispatch(workspaceRoot, taskId, employeeId, planEmployee, {
          threadId,
          link,
          roleFile,
          role: employeeName,
          created: true,
        });
        appendEvent(
          workspaceRoot,
          taskId,
          "info",
          `首次创建员工线程 ${employeeId}，上下文模式=${contextMode}`,
          {
            stepId: step.id,
            employeeId,
            threadId,
            link,
            contextMode,
            dispatchId,
            employeeMemoryInjected: Boolean(employeeMemory),
            knowledgeInjected: Boolean(knowledgeContext),
            checkpointInjected: Boolean(taskCheckpoint),
          },
        );
      }
    } catch (error) {
      if (dispatchRecord && !sent) {
        try {
          dispatchRecord = markDispatch(taskDir, step.id, {
            status: DISPATCH_STATUS.FAILED,
            last_error: error.message,
            updated_at: nowIso(),
          });
        } catch {
          // best effort audit
        }
      }
      if (isParentInactiveError(error)) {
        const waitFile = path.join(taskDir, "parent-wait.json");
        let attempts = 1;
        let since = nowIso();
        if (fs.existsSync(waitFile)) {
          try {
            const prev = readJson(waitFile, "parent-wait.json");
            attempts = Number(prev.attempts || 1) + 1;
            since = prev.since || since;
          } catch {
            // ignore corrupt sidecar
          }
        }
        if (attempts === 1 || attempts % 6 === 1) {
          appendEvent(
            workspaceRoot,
            taskId,
            "warn",
            `T3 父线程上下文不活跃（parent_not_active），步骤 ${step.id} 已暂停并等待父线程恢复后自动重试（不阻塞任务）`,
            { stepId: step.id, employeeId, parentInactive: true, attempts },
          );
        }
        try {
          await withTaskLock(taskId, () => engine.reset(workspaceRoot, taskDir, { step: step.id }));
        } catch {
          // best effort
        }
        try {
          writeJsonAtomic(waitFile, {
            task_id: taskId,
            step_id: step.id,
            employee_id: employeeId,
            stage: "dispatch",
            reason: error.message,
            since,
            attempts,
            updated_at: nowIso(),
          });
        } catch {
          // best effort visibility only
        }
        return { kind: "parent_wait", stepId: step.id, employeeId, errorMessage: error.message };
      }
      appendEvent(workspaceRoot, taskId, "error", `派发步骤 ${step.id} 失败: ${error.message}`, {
        stepId: step.id,
        employeeId,
        dispatchId,
      });
      try {
        await withTaskLock(taskId, () => engine.reset(workspaceRoot, taskDir, { step: step.id }));
      } catch {
        // best effort
      }
      throw error;
    }

    const waitFile = path.join(taskDir, "parent-wait.json");
    if (fs.existsSync(waitFile)) {
      clearParentWaitFile(taskDir);
      appendEvent(workspaceRoot, taskId, "info", `T3 父线程上下文已恢复，步骤 ${step.id} 已重新派发`, {
        stepId: step.id,
        employeeId,
      });
    }

    return awaitAndFinish({
      config,
      workspaceRoot,
      taskDir,
      taskId,
      step: executedStep,
      bridge,
      job,
      employeeId,
      employeeName,
      threadId,
      contextMode,
      dispatch: dispatchRecord,
      startedAtMs,
    });
  }

  async function awaitAndFinish({
    config,
    workspaceRoot,
    taskDir,
    taskId,
    step,
    bridge,
    job,
    employeeId,
    employeeName,
    threadId,
    contextMode = "",
    dispatch = null,
    startedAtMs = null,
  }) {
    const timeoutMs = config.waitTimeoutMs || 600000;
    const parentRetryMs = Math.max(50, Number(config.parentRetryMs) || 10000);
    const dispatchId = dispatch?.dispatch_id || "";
    const minPosition =
      dispatch?.baseline_position === null || dispatch?.baseline_position === undefined
        ? undefined
        : Number(dispatch.baseline_position);
    const verifyOwnership = async () => {
      const registryEntry = await withRegistryLock(workspaceRoot, () => {
        const registry = ensureRegistryInitialized(workspaceRoot);
        const entry = registry.employees[employeeId];
        if (!entry || typeof entry !== "object") return null;
        return {
          status: entry.status || "uninitialized",
          threadId: entry.threadId || entry.thread_id || "",
          last_task_id: entry.last_task_id || "",
        };
      });
      return checkResumeOwnership({ taskId, taskDir, step, registryEntry });
    };
    let deadline = Date.now() + timeoutMs;
    let waitRes = null;
    let parentWaitLogged = false;
    const waitFile = path.join(taskDir, "parent-wait.json");
    const markParentWait = (stage, error) => {
      if (!parentWaitLogged) {
        parentWaitLogged = true;
        appendEvent(
          workspaceRoot,
          taskId,
          "warn",
          `T3 父线程上下文不活跃（parent_not_active），步骤 ${step.id} 保持 RUNNING 并等待父线程恢复后继续（不阻塞任务）`,
          { stepId: step.id, employeeId, threadId, stage },
        );
      }
      try {
        writeJsonAtomic(waitFile, {
          task_id: taskId,
          step_id: step.id,
          employee_id: employeeId,
          thread_id: threadId,
          stage,
          reason: error?.message || String(error),
          since: nowIso(),
          attempts: 1,
          updated_at: nowIso(),
        });
      } catch {
        // best effort
      }
    };
    const clearParentWaitIfRecovered = () => {
      if (!parentWaitLogged) return;
      parentWaitLogged = false;
      clearParentWaitFile(taskDir);
      appendEvent(workspaceRoot, taskId, "info", `T3 父线程上下文已恢复，步骤 ${step.id} 继续读取/执行`, {
        stepId: step.id,
        employeeId,
        threadId,
      });
    };
    const sleepJob = async (ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (job.cancelled) throw new CancelledError();
        if (job.aborted) throw new AbortedError();
        await sleep(Math.min(200, Math.max(1, end - Date.now())));
      }
    };
    for (;;) {
      if (job.cancelled) throw new CancelledError();
      if (job.aborted) throw new AbortedError();
      if (Date.now() >= deadline) {
        const reason = `等待员工 ${employeeId} 完成步骤 ${step.id} 超时（${Math.round(timeoutMs / 1000)}s）`;
        appendEvent(workspaceRoot, taskId, "error", reason, { stepId: step.id, employeeId, threadId });
        await withTaskLock(taskId, () => engine.block(workspaceRoot, taskDir, { reason, step: step.id }));
        appendEvent(workspaceRoot, taskId, "error", "超时后步骤与任务已置为 BLOCKED");
        return { kind: "fatal", stepId: step.id, reason };
      }
      const chunk = Math.min(5000, Math.max(1000, deadline - Date.now()));
      try {
        waitRes = await bridge.wait({ threadId, timeoutMs: chunk });
      } catch (error) {
        if (job.cancelled) throw new CancelledError();
        if (job.aborted) throw new AbortedError();
        if (isParentInactiveError(error)) {
          markParentWait("wait", error);
          deadline += parentRetryMs;
          await sleepJob(parentRetryMs);
          continue;
        }
        throw new Error(`等待员工线程回传失败: ${error.message}`);
      }
      if (job.cancelled) throw new CancelledError();
      if (job.aborted) throw new AbortedError();
      clearParentWaitIfRecovered();
      const status = String(waitRes?.status || "").toLowerCase();
      const pending =
        Boolean(waitRes?.timedOut) ||
        ["running", "starting", "preparing", "queued", "waiting"].includes(status);
      if (!pending) break;
      if (bridge.isMock) await sleep(50);
    }

    let readRes = null;
    for (;;) {
      if (job.cancelled) throw new CancelledError();
      if (job.aborted) throw new AbortedError();
      try {
        readRes = await bridge.read({ threadId, minPosition });
        clearParentWaitIfRecovered();
        break;
      } catch (error) {
        if (job.cancelled) throw new CancelledError();
        if (job.aborted) throw new AbortedError();
        if (isParentInactiveError(error)) {
          markParentWait("read", error);
          deadline += parentRetryMs;
          await sleepJob(parentRetryMs);
          continue;
        }
        throw new Error(`读取员工回传失败: ${error.message}`);
      }
    }
    const ownershipAfterRead = await verifyOwnership();
    if (!ownershipAfterRead.ok) {
      appendEvent(
        workspaceRoot,
        taskId,
        "error",
        `步骤 ${step.id} 回传归属核对失败：${ownershipAfterRead.reason}`,
        { stepId: step.id, employeeId, threadId, dispatchId: dispatchId || null },
      );
      throw new Error(`回传归属核对失败：${ownershipAfterRead.reason}`);
    }
    const proto = readRes.protocol;
    let result = proto.ok ? proto.status : "FAIL";
    let summary = proto.ok
      ? proto.summary
      : `无法解析四行回传：${(readRes.lastAssistantText || "(空)").slice(0, 180)}`;
    const artifact = proto.ok ? proto.artifact || "NONE" : "NONE";
    const outputList = Array.isArray(step.outputs) ? step.outputs : [];

    if (result === "PASS") {
      if (bridge.isMock) {
        for (const rel of outputList) {
          const abs = resolveWorkspacePath(workspaceRoot, rel);
          if (!abs) continue;
          if (!fs.existsSync(abs)) {
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(
              abs,
              `# 模拟产物\n\n- task_id: ${taskId}\n- step_id: ${step.id}\n- employee: ${employeeId}\n- summary: ${summary}\n- mode: mock-demo\n`,
              "utf8",
            );
          }
        }
      }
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
        if (stat.mtimeMs + 1000 < effectiveStartedAtMs) {
          missing.push(`${rel}（非本次生成/过期）`);
        }
      };
      for (const rel of outputList) checkOutput(rel);
      if (artifact !== "NONE") checkOutput(artifact);
      if (missing.length) {
        result = "FAIL";
        summary = `员工报告 PASS 但声明的输出文件缺失或越界${strict ? "（strict：为空/非本次生成）" : ""}: ${missing.join(", ")}`;
      }
    }

    const artifacts = [];
    for (const item of outputList) artifacts.push(item);
    if (artifact !== "NONE" && !artifacts.includes(artifact)) artifacts.push(artifact);

    appendEvent(
      workspaceRoot,
      taskId,
      result === "PASS" ? "success" : "warn",
      `员工 ${employeeId} 回传 ${proto.ok ? proto.status : "INVALID"}: ${summary}`,
      {
        stepId: step.id,
        employeeId,
        threadId,
        status: proto.ok ? proto.status : "INVALID",
        artifact,
        nextAction: proto.ok ? proto.nextAction : "",
        dispatchId: dispatchId || null,
      },
    );

    if (result === "BLOCKED") {
      clearApprovalResume(taskDir);
      return {
        kind: "blocked",
        stepId: step.id,
        employeeId,
        employeeName,
        threadId,
        reason: `员工 ${employeeId} 返回 BLOCKED：${summary}`,
        summary,
      };
    }

    const finishRes = await withTaskLock(taskId, () =>
      engine.finish(workspaceRoot, taskDir, {
        step: step.id,
        result,
        summary,
        artifacts,
        failureClass: result === "FAIL" ? "EMPLOYEE_FAIL" : "",
        dispatchId,
      }),
    );
    try {
      markDispatch(taskDir, step.id, {
        status: DISPATCH_STATUS.FINISHED,
        result,
        finished_at: nowIso(),
        summary,
      });
    } catch {
      // best effort audit
    }
    const approvalRecord = readApprovalResume(taskDir);
    if (approvalRecord && approvalRecord.step_id === step.id) {
      clearApprovalResume(taskDir);
    }
    appendEvent(
      workspaceRoot,
      taskId,
      result === "PASS" ? "success" : "warn",
      `步骤 ${step.id} 记录为 ${result}（task=${finishRes.task_status}${finishRes.retried ? "，将在重试预算内自动重试" : ""}）`,
      {
        stepId: step.id,
        stepStatus: finishRes.step_status,
        taskStatus: finishRes.task_status,
        attempt: finishRes.attempt,
        retryCount: finishRes.retry_count,
        maxRetries: finishRes.max_retries,
        retried: Boolean(finishRes.retried),
        contextMode,
        elapsedMs:
          Number.isFinite(startedAtMs)
            ? Math.max(0, Date.now() - startedAtMs)
            : step.started_at
              ? Math.max(0, Date.now() - Date.parse(step.started_at))
              : null,
      },
    );
    if (result === "PASS") {
      try {
        const memoryRes = recordEmployeeExperience(workspaceRoot, employeeId, {
          task_id: taskId,
          step_id: step.id,
          title: step.title || step.id,
          result,
          summary,
          artifacts,
          source_file: artifact !== "NONE" ? artifact : outputList[0] || "",
          next_action: proto.ok ? proto.nextAction : "",
          mock: Boolean(bridge.isMock),
          dispatch_id: dispatchId || null,
        });
        if (!memoryRes.duplicate) {
          appendEvent(
            workspaceRoot,
            taskId,
            "info",
            `已更新员工 ${employeeId} 长期经验包（playbook/memory/task-index）`,
            {
              stepId: step.id,
              employeeId,
              contextMode,
              memoryDir: memoryRes.dir,
              inboxIngested: memoryRes.inbox_ingested,
            },
          );
        }
      } catch (error) {
        appendEvent(workspaceRoot, taskId, "warn", `更新员工 ${employeeId} 经验包失败: ${error.message}`, {
          stepId: step.id,
          employeeId,
        });
      }
    }
    return { kind: "finished", stepId: step.id, result, finishRes };
  }

  return { start, stop, isRunning, listRunning, waitForIdle, getJob: (taskId) => jobs.get(taskId) };
}
