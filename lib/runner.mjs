import { runLoop, clearParentWaitFile, CancelledError, AbortedError } from "./scheduler.mjs";
import { createEmployeeRegistry } from "./employee-registry.mjs";
import { resolveWorkspacePath, snapshotOutputs, validateOutputs } from "./output-validator.mjs";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  appendEvent,
  nowIso,
  readJson,
  writeJsonAtomic,
} from "./workspace.mjs";
import { tryAcquireRunLease } from "./fs-lock.mjs";
import { buildStepPrompt, isParentInactiveError } from "./t3-bridge.mjs";
import { buildStepContext } from "./context-builder.mjs";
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
  recordEmployeeExperience,
} from "./employee-memory.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildApprovalResumeMessage({ note, taskId, stepId }) {
  return [
    `用户已批准审批请求（备注：${note || "同意继续"}）。`,
    `请继续完成当前步骤 ${stepId}（task_id: ${taskId}），遵守你的角色规范与步骤输出/验收要求。`,
    "结束时仍严格回复四行协议：STATUS / ARTIFACT / SUMMARY / NEXT_ACTION（总长度 ≤200 字）。",
  ].join("\n");
}

export function createTaskRunner({ engine, getConfig, getBridge, onTaskNotify = null }) {
  const jobs = new Map();
  const taskLocks = new Map();
  const { getEmployeeSnapshot, updateEmployeeAfterDispatch, readEmployee, rotateEmployee } = createEmployeeRegistry();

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
      appendEvent(job.workspaceRoot, taskId, "warn", "收到停止自动推进请求；当前等待结束后暂停");
    } catch {
      // ignore
    }
    return true;
  }

  function start(taskId) {
    if (jobs.has(taskId)) {
      return { started: false, alreadyRunning: true, owner: null };
    }
    const config = getConfig();
    const lease = tryAcquireRunLease(config.workspaceRoot, taskId);
    if (!lease.acquired) {
      return { started: false, alreadyRunning: true, owner: lease.owner || null };
    }
    const job = { cancelled: false, aborted: false, startedAt: nowIso(), workspaceRoot: config.workspaceRoot, lease };
    jobs.set(taskId, job);
    job.promise = runLoop({ taskId, job, config, engine, getConfig, getBridge, runStepWorker, withTaskLock, onTaskNotify }).finally(() => {
      try {
        job.lease?.release();
      } catch {
        // best effort
      }
      if (jobs.get(taskId) === job) jobs.delete(taskId);
    });
    return { started: true, alreadyRunning: false };
  }

  async function runStepWorker({ workspaceRoot, taskDir, taskId, state, step, bridge, job, resume }) {
    if (job.cancelled) return { kind: "cancelled", stepId: step.id };
    if (job.aborted) return { kind: "aborted", stepId: step.id };
    const config = getConfig();
    const employeeId = step.employee;
    const planEmployee = state.plan_employees?.[employeeId] || {};

    if (resume) {
      const snapshot = await readEmployee(workspaceRoot, employeeId, planEmployee);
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

      let resumeDispatch = ownership.dispatch;
      const approvalResume = readApprovalResume(taskDir);
      if (approvalResume && approvalResume.step_id === step.id) {
        if (
          approvalResume.task_id !== taskId ||
          String(approvalResume.employee || "") !== employeeId ||
          Number(approvalResume.attempt) !== Number(step.attempt) ||
          approvalResume.dispatch_id !== step.dispatch_id ||
          approvalResume.thread_id !== threadId
        ) {
          throw new Error(
            `步骤 ${step.id} 的审批恢复记录与当前任务/尝试不匹配，无法确认待发送动作；请核对员工线程后重置步骤`,
          );
        }
        const status = String(approvalResume.status || "");
        if (!["pending", "sent"].includes(status)) {
          throw new Error(
            `步骤 ${step.id} 的审批恢复指令发送状态未确认（${status || "unknown"}），禁止直接重发；请核对员工线程后重置步骤`,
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
            const sendRes = await bridge.send({
              threadId,
              message: buildApprovalResumeMessage({
                note: approvalResume.note || "",
                taskId,
                stepId: step.id,
              }),
              freshContext: false,
              dispatchId: approvalResume.decision_id || ownership.dispatch.dispatch_id || "",
            });
            const sentApproval = {
              ...sendingRecord,
              status: "sent",
              run_id: sendRes?.runId || sendingRecord.run_id || null,
              workflow_run_id: sendRes?.workflowRunId || sendingRecord.workflow_run_id || null,
              sent_at: nowIso(),
            };
            writeApprovalResume(taskDir, sentApproval);
            resumeDispatch = {
              ...resumeDispatch,
              run_id: sentApproval.run_id || resumeDispatch.run_id || null,
              workflow_run_id: sentApproval.workflow_run_id || resumeDispatch.workflow_run_id || null,
            };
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
                runId: sentApproval.run_id || null,
                workflowRunId: sentApproval.workflow_run_id || null,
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
              status: "unconfirmed",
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
        } else if (approvalResume.run_id || approvalResume.workflow_run_id) {
          resumeDispatch = {
            ...resumeDispatch,
            run_id: approvalResume.run_id || resumeDispatch.run_id || null,
            workflow_run_id: approvalResume.workflow_run_id || resumeDispatch.workflow_run_id || null,
          };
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
        dispatch: resumeDispatch,
        startedAtMs: step.started_at ? Date.parse(step.started_at) : null,
        environmentId: String(planEmployee.environmentId || snapshot.environmentId || "").trim(),
      });
    }

    let snapshot = await getEmployeeSnapshot(
      workspaceRoot,
      employeeId,
      planEmployee,
      step.role_file || "",
    );
    const rotateAfterRuns = Math.max(0, Number(config.rotateAfterRuns) || 0);
    let rotatedFromThreadId = "";
    if (
      rotateAfterRuns > 0 &&
      bridge.supportsFreshContext === false &&
      snapshot.status === "active" &&
      snapshot.threadId &&
      snapshot.last_task_id !== taskId &&
      (Number(snapshot.run_count) || 0) >= rotateAfterRuns
    ) {
      const rotated = await rotateEmployee(workspaceRoot, employeeId, {
        reason: `auto-rotate after ${snapshot.run_count} runs (limit=${rotateAfterRuns})`,
      });
      rotatedFromThreadId = rotated.archived_thread_id || "";
      appendEvent(
        workspaceRoot,
        taskId,
        "info",
        `员工 ${employeeId} 线程已达轮转阈值（${snapshot.run_count}/${rotateAfterRuns}），已归档旧线程并准备创建新线程接棒`,
        {
          stepId: step.id,
          employeeId,
          archivedThreadId: rotatedFromThreadId,
          rotateAfterRuns,
        },
      );
      snapshot = await getEmployeeSnapshot(
        workspaceRoot,
        employeeId,
        planEmployee,
        step.role_file || "",
      );
    }
    const targetEnvironmentId =
      String(planEmployee.environmentId || snapshot.environmentId || "").trim();
    const roleFile = snapshot.effective_role_file || snapshot.role_file;
    const employeeName = planEmployee.name || snapshot.role || employeeId;
    const reusedThread = snapshot.status === "active" && Boolean(snapshot.threadId);
    const reusedThreadHasHistory = reusedThread && bridge.supportsFreshContext === false;
    const {
      contextMode,
      freshContext,
      knowledgeMode,
      knowledgeDirs,
      employeeMemory,
      knowledgeContext,
      taskCheckpoint,
    } = buildStepContext({
      workspaceRoot,
      step,
      snapshot,
      planEmployee,
      taskId,
      state,
      employeeId,
      employeeName,
      isMock: bridge.isMock,
      reusedThreadHasHistory,
    });
    const compactPrompt = reusedThread && (bridge.supportsFreshContext === false || contextMode === "resume");
    const experienceInbox = employeeInboxRelativePath(employeeId, taskId, step.id);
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
      compact: compactPrompt,
      knowledgeMode,
    });

    const staleApprovalResume = readApprovalResume(taskDir);
    if (staleApprovalResume && staleApprovalResume.step_id === step.id) {
      clearApprovalResume(taskDir);
    }
    const outputBaseline = snapshotOutputs(workspaceRoot, step);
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
        compactPrompt,
        knowledgeMode,
        knowledgeDirs,
        promptChars: prompt.length,
        employeeMemoryChars: employeeMemory.length,
        knowledgeChars: knowledgeContext.length,
        checkpointChars: taskCheckpoint.length,
      },
    );

    let threadId = "";
    const beginDispatch = (threadId, baselinePosition) => writeDispatch(taskDir, step.id, {
      dispatch_id: dispatchId,
      task_id: taskId,
      step_id: step.id,
      employee: employeeId,
      attempt: started.attempt,
      output_baseline: outputBaseline,
      plan_version: state.plan_version ?? null,
      mode: bridge.isMock ? "mock" : "t3",
      transport: bridge.transport || (bridge.isMock ? "mock" : "mcp"),
      status: DISPATCH_STATUS.SENDING,
      thread_id: threadId,
      baseline_position: baselinePosition,
      run_id: null,
      workflow_run_id: null,
      created_at: nowIso(),
    });
    let dispatchRecord = null;
    let sent = false;
    try {
      if (snapshot.status === "active" && snapshot.threadId) {
        threadId = snapshot.threadId;
        let baselinePosition = null;
        if (!bridge.supportsRunId) {
          try {
            const before = await bridge.read({ threadId });
            baselinePosition = maxMessagePosition(before);
          } catch (error) {
            if (isParentInactiveError(error)) throw error;
            // Baseline is best-effort; ownership checks still gate resume.
          }
        }
        dispatchRecord = beginDispatch(threadId, baselinePosition);
        const sendRes = await bridge.send({
          threadId,
          message: prompt,
          freshContext,
          dispatchId,
          environmentId: targetEnvironmentId,
        });
        sent = true;
        dispatchRecord = markDispatch(taskDir, step.id, {
          status: DISPATCH_STATUS.SENT,
          run_id: sendRes?.runId || null,
          workflow_run_id: sendRes?.workflowRunId || null,
          delivery: sendRes?.delivery || null,
          sent_at: nowIso(),
        });
        await updateEmployeeAfterDispatch(workspaceRoot, taskId, employeeId, planEmployee, {
          threadId,
          roleFile,
          role: employeeName,
          created: false,
        });
        const contextResetLabel =
          bridge.supportsFreshContext === false
            ? "（CLI/Workflow 复用原会话历史）"
            : freshContext
              ? "（freshContext=true）"
              : "（freshContext=false）";
        appendEvent(
          workspaceRoot,
          taskId,
          "info",
          `复用员工线程 ${employeeId}${contextResetLabel}，上下文模式=${contextMode}`,
          {
            stepId: step.id,
            employeeId,
            threadId,
            link: snapshot.link,
            freshContext: bridge.supportsFreshContext === false ? false : freshContext,
            contextMode,
            dispatchId,
            runId: sendRes?.runId || null,
            workflowRunId: sendRes?.workflowRunId || null,
            employeeMemoryInjected: Boolean(employeeMemory),
            knowledgeInjected: Boolean(knowledgeContext),
            checkpointInjected: Boolean(taskCheckpoint),
          },
        );
      } else {
        const title = `员工-${employeeId}（${employeeName}）`;
        dispatchRecord = beginDispatch(null, null);
        const launched = await bridge.launch({
          title,
          message: prompt,
          dispatchId,
          environmentId: targetEnvironmentId,
        });
        if (!launched.threadId) throw new Error("t3_thread_launch 未返回 threadId");
        threadId = launched.threadId;
        sent = true;
        const link = launched.link || snapshot.link || null;
        dispatchRecord = markDispatch(taskDir, step.id, {
          status: DISPATCH_STATUS.SENT,
          thread_id: threadId,
          run_id: launched.runId || null,
          workflow_run_id: launched.workflowRunId || null,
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
            runId: launched.runId || null,
            workflowRunId: launched.workflowRunId || null,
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
      if (!sent && isParentInactiveError(error)) {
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
      // Delivery may already have happened. Keep the dispatch identity until
      // the scheduler blocks this attempt, including if we crash in between.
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
      promptChars: prompt.length,
      compactPrompt,
      rotated: Boolean(rotatedFromThreadId),
      environmentId: targetEnvironmentId,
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
    promptChars = null,
    compactPrompt = false,
    rotated = false,
    environmentId = "",
  }) {
    const timeoutMs = config.waitTimeoutMs || 600000;
    const parentRetryMs = Math.max(50, Number(config.parentRetryMs) || 10000);
    const dispatchId = dispatch?.dispatch_id || "";
    const runId = dispatch?.run_id || "";
    const workflowRunId = dispatch?.workflow_run_id || "";
    const minPosition =
      dispatch?.baseline_position === null || dispatch?.baseline_position === undefined
        ? undefined
        : Number(dispatch.baseline_position);
    const verifyOwnership = async () => {
      const registryEntry = await readEmployee(workspaceRoot, employeeId);
      return checkResumeOwnership({ taskId, taskDir, step, registryEntry });
    };
    let deadline = performance.now() + timeoutMs;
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
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        const reason = `等待员工 ${employeeId} 完成步骤 ${step.id} 超时（${timeoutMs / 1000}s）`;
        appendEvent(workspaceRoot, taskId, "error", reason, { stepId: step.id, employeeId, threadId });
        await withTaskLock(taskId, () => engine.block(workspaceRoot, taskDir, { reason, step: step.id }));
        appendEvent(workspaceRoot, taskId, "error", "超时后步骤与任务已置为 BLOCKED");
        return { kind: "fatal", stepId: step.id, reason };
      }
      const chunk = Math.min(5000, Math.max(1000, Math.ceil(remaining)));
      try {
        waitRes = await bridge.wait({ threadId, runId, workflowRunId, timeoutMs: chunk, environmentId });
      } catch (error) {
        if (job.cancelled) throw new CancelledError();
        if (job.aborted) throw new AbortedError();
        if (isParentInactiveError(error)) {
          markParentWait("wait", error);
          await sleepJob(parentRetryMs);
          // A rejected wait, persistence and timer drift are all parent downtime.
          deadline = performance.now() + remaining;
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
        readRes = await bridge.read({ threadId, runId, workflowRunId, minPosition, environmentId });
        clearParentWaitIfRecovered();
        break;
      } catch (error) {
        if (job.cancelled) throw new CancelledError();
        if (job.aborted) throw new AbortedError();
        if (isParentInactiveError(error)) {
          markParentWait("read", error);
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
      : readRes.error
        ? `员工执行失败：${String(readRes.error).slice(0, 200)}`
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
      const { missing, strict } = validateOutputs({
        workspaceRoot, step, artifact, startedAtMs, baseline: dispatch?.output_baseline,
      });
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
          prompt_chars: promptChars,
          elapsed_ms: Number.isFinite(startedAtMs) ? Math.max(0, Date.now() - startedAtMs) : null,
          compact: compactPrompt,
          rotated,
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
