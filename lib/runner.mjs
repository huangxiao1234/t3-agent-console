import fs from "node:fs";
import path from "node:path";
import {
  appendEvent,
  ensureRegistryInitialized,
  nowIso,
  readJson,
  saveRegistry,
  taskDirOf,
  taskStatePath,
} from "./workspace.mjs";
import { buildStepPrompt } from "./t3-bridge.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

export function createTaskRunner({ engine, getConfig, getBridge }) {
  const jobs = new Map();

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
      return { started: false, alreadyRunning: true };
    }
    const job = { cancelled: false, startedAt: nowIso() };
    jobs.set(taskId, job);
    job.promise = runLoop(taskId, job).finally(() => {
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

  function ensureEmployee(registry, employeeId, planEmployee, workspaceRoot) {
    let entry = registry.employees[employeeId];
    if (!entry || typeof entry !== "object") {
      entry = {
        role: planEmployee?.name || employeeId,
        role_file: planEmployee?.role_file || `.agents/roles/${employeeId}.md`,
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
    const roleFilePath = path.isAbsolute(entry.role_file)
      ? entry.role_file
      : path.resolve(workspaceRoot, entry.role_file);
    if (!fs.existsSync(roleFilePath)) {
      throw new Error(
        `角色规范文件不存在: ${entry.role_file}（员工 ${employeeId}）。请先初始化示例角色或在计划中提供有效 role_file`,
      );
    }
    return entry;
  }

  async function runLoop(taskId, job) {
    const config = getConfig();
    const workspaceRoot = config.workspaceRoot;
    const taskDir = taskDirOf(workspaceRoot, taskId);
    const bridge = getBridge(config.mode);
    let activeStepId = "";
    try {
      appendEvent(workspaceRoot, taskId, "info", `自动执行开始（模式：${config.mode === "mock" ? "本地演示模拟" : "T3 Code 真实线程"}）`);
      for (let iteration = 0; iteration < 500; iteration += 1) {
        if (job.cancelled) {
          appendEvent(workspaceRoot, taskId, "warn", "自动推进已停止（当前步骤保持原状态，可稍后继续）");
          return;
        }
        const state = readJson(taskStatePath(workspaceRoot, taskId), "STATE.json");
        if (state.status === "WAITING_APPROVAL") {
          appendEvent(workspaceRoot, taskId, "warn", "任务正在等待人工审批，自动推进暂停");
          return;
        }
        if (state.status === "DONE") {
          appendEvent(workspaceRoot, taskId, "success", "任务已完成（DONE）");
          return;
        }
        if (state.status === "BLOCKED") {
          appendEvent(workspaceRoot, taskId, "error", `任务处于 BLOCKED：${state.last_error || "需要人工处理"}`);
          return;
        }
        if (state.status === "INIT") {
          throw new Error("任务尚未应用计划，请先创建/更新计划");
        }

        const runningSteps = (state.steps || []).filter((s) => s.status === "RUNNING");
        if (runningSteps.length) {
          const step = runningSteps[0];
          activeStepId = step.id;
          await resumeRunningStep({ workspaceRoot, taskDir, taskId, state, step, bridge, job });
          activeStepId = "";
          continue;
        }

        const readyRes = await engine.ready(workspaceRoot, taskDir);
        if (!readyRes.ready || readyRes.ready.length === 0) {
          appendEvent(workspaceRoot, taskId, "warn", "当前没有 ready 步骤，停止自动推进；请检查依赖、审批或状态");
          return;
        }
        const step = readyRes.ready[0];
        activeStepId = step.id;
        await runReadyStep({ config, workspaceRoot, taskDir, taskId, state, step, bridge, job });
        activeStepId = "";
      }
      appendEvent(workspaceRoot, taskId, "warn", "达到最大自动推进轮数，已暂停；请检查任务状态");
    } catch (error) {
      if (error instanceof CancelledError) {
        appendEvent(workspaceRoot, taskId, "warn", "自动推进已停止（当前步骤保持原状态，可稍后继续）");
        return;
      }
      appendEvent(workspaceRoot, taskId, "error", `自动执行异常: ${error.message}`);
      try {
        const state = readJson(taskStatePath(workspaceRoot, taskId), "STATE.json");
        if (state.status === "RUNNING") {
          const running = (state.steps || []).find((s) => s.status === "RUNNING");
          await engine.block(workspaceRoot, taskDir, {
            reason: `控制台自动化执行异常: ${error.message}`,
            step: running?.id || "",
          });
          appendEvent(workspaceRoot, taskId, "error", "任务已置为 BLOCKED；修复问题后可重置步骤并重新运行");
        }
      } catch {
        // best effort
      }
    }
  }

  async function runReadyStep({ config, workspaceRoot, taskDir, taskId, state, step, bridge, job }) {
    const employeeId = step.employee;
    const planEmployee = state.plan_employees?.[employeeId] || {};
    const registry = ensureRegistryInitialized(workspaceRoot);
    const entry = ensureEmployee(registry, employeeId, planEmployee, workspaceRoot);
    const roleFile = entry.role_file;
    const employeeName = planEmployee.name || entry.role || employeeId;
    const prompt = buildStepPrompt({
      taskId,
      workspaceRoot,
      state,
      step,
      employeeId,
      employeeName,
      roleFile,
      planEmployee,
    });

    const started = await engine.start(workspaceRoot, taskDir, step.id);
    appendEvent(
      workspaceRoot,
      taskId,
      "info",
      `开始步骤 ${step.id}（员工 ${employeeId}，第 ${started.attempt} 次尝试）`,
      { stepId: step.id, employeeId, attempt: started.attempt },
    );

    let threadId = "";
    try {
      if (entry.status === "active" && entry.threadId) {
        threadId = entry.threadId;
        const freshContext = entry.last_task_id !== taskId;
        await bridge.send({ threadId, message: prompt, freshContext });
        const now = nowIso();
        entry.role = employeeName;
        entry.role_file = roleFile;
        entry.threadId = threadId;
        entry.status = "active";
        entry.last_used_at = now;
        entry.last_task_id = taskId;
        saveRegistry(workspaceRoot, registry);
        appendEvent(
          workspaceRoot,
          taskId,
          "info",
          `复用员工线程 ${employeeId}${freshContext ? "（freshContext=true）" : "（freshContext=false）"}`,
          { stepId: step.id, employeeId, threadId, link: entry.link, freshContext },
        );
      } else {
        const title = `员工-${employeeId}（${employeeName}）`;
        const launched = await bridge.launch({ title, message: prompt });
        if (!launched.threadId) throw new Error("t3_thread_launch 未返回 threadId");
        threadId = launched.threadId;
        const now = nowIso();
        entry.role = employeeName;
        entry.role_file = roleFile;
        entry.threadId = threadId;
        entry.link = launched.link || entry.link || null;
        entry.status = "active";
        entry.created_at = entry.created_at || now;
        entry.last_used_at = now;
        entry.last_task_id = taskId;
        saveRegistry(workspaceRoot, registry);
        appendEvent(
          workspaceRoot,
          taskId,
          "info",
          `首次创建员工线程 ${employeeId}`,
          { stepId: step.id, employeeId, threadId, link: entry.link },
        );
      }
    } catch (error) {
      appendEvent(workspaceRoot, taskId, "error", `派发步骤 ${step.id} 失败: ${error.message}`, {
        stepId: step.id,
        employeeId,
      });
      try {
        await engine.reset(workspaceRoot, taskDir, { step: step.id });
      } catch {
        // best effort
      }
      throw error;
    }

    await awaitAndFinish({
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
    });
  }

  async function resumeRunningStep({ workspaceRoot, taskDir, taskId, state, step, bridge, job }) {
    const employeeId = step.employee;
    const planEmployee = state.plan_employees?.[employeeId] || {};
    const registry = ensureRegistryInitialized(workspaceRoot);
    const entry = registry.employees[employeeId];
    if (!entry || entry.status !== "active" || !(entry.threadId || entry.thread_id)) {
      throw new Error(`步骤 ${step.id} 处于 RUNNING，但员工 ${employeeId} 没有可用的 active 线程记录`);
    }
    normalizeEntry(entry, employeeId, planEmployee);
    const threadId = entry.threadId;
    appendEvent(workspaceRoot, taskId, "info", `检测到运行中的步骤 ${step.id}，继续等待员工 ${employeeId} 回传`, {
      stepId: step.id,
      employeeId,
      threadId,
    });
    await awaitAndFinish({
      config: getConfig(),
      workspaceRoot,
      taskDir,
      taskId,
      step,
      bridge,
      job,
      employeeId,
      employeeName: planEmployee.name || entry.role || employeeId,
      threadId,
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
  }) {
    const timeoutMs = config.waitTimeoutMs || 600000;
    const deadline = Date.now() + timeoutMs;
    let waitRes = null;
    for (;;) {
      if (job.cancelled) throw new CancelledError();
      if (Date.now() >= deadline) {
        const reason = `等待员工 ${employeeId} 完成步骤 ${step.id} 超时（${Math.round(timeoutMs / 1000)}s）`;
        appendEvent(workspaceRoot, taskId, "error", reason, { stepId: step.id, employeeId, threadId });
        await engine.block(workspaceRoot, taskDir, { reason, step: step.id });
        appendEvent(workspaceRoot, taskId, "error", "超时后步骤与任务已置为 BLOCKED");
        return;
      }
      const chunk = Math.min(5000, Math.max(1000, deadline - Date.now()));
      try {
        waitRes = await bridge.wait({ threadId, timeoutMs: chunk });
      } catch (error) {
        if (job.cancelled) throw new CancelledError();
        throw new Error(`等待员工线程回传失败: ${error.message}`);
      }
      if (job.cancelled) throw new CancelledError();
      const status = String(waitRes?.status || "").toLowerCase();
      const pending =
        Boolean(waitRes?.timedOut) ||
        ["running", "starting", "preparing", "queued", "waiting"].includes(status);
      if (!pending) break;
      if (bridge.isMock) await sleep(50);
    }

    const readRes = await bridge.read({ threadId });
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
          const abs = path.isAbsolute(rel) ? rel : path.resolve(workspaceRoot, rel);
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
      const missing = [];
      for (const rel of outputList) {
        const abs = path.isAbsolute(rel) ? rel : path.resolve(workspaceRoot, rel);
        if (!fs.existsSync(abs)) missing.push(rel);
      }
      if (artifact !== "NONE") {
        const abs = path.isAbsolute(artifact) ? artifact : path.resolve(workspaceRoot, artifact);
        if (!fs.existsSync(abs)) missing.push(artifact);
      }
      if (missing.length) {
        result = "FAIL";
        summary = `员工报告 PASS 但声明的输出文件缺失: ${missing.join(", ")}`;
      }
    }

    const artifacts = [];
    for (const item of outputList) artifacts.push(item);
    if (artifact !== "NONE" && !artifacts.includes(artifact)) artifacts.push(artifact);

    appendEvent(
      workspaceRoot,
      taskId,
      result === "PASS" ? "success" : result === "BLOCKED" ? "warn" : "warn",
      `员工 ${employeeId} 回传 ${proto.ok ? proto.status : "INVALID"}: ${summary}`,
      {
        stepId: step.id,
        employeeId,
        threadId,
        status: proto.ok ? proto.status : "INVALID",
        artifact,
        nextAction: proto.ok ? proto.nextAction : "",
      },
    );

    if (result === "BLOCKED") {
      await engine.requestApproval(workspaceRoot, taskDir, {
        step: step.id,
        reason: `员工 ${employeeId} 返回 BLOCKED：${summary}`,
      });
      appendEvent(workspaceRoot, taskId, "warn", "任务进入 WAITING_APPROVAL，等待用户在控制台批准或拒绝", {
        stepId: step.id,
        reason: summary,
      });
      return;
    }

    const finishRes = await engine.finish(workspaceRoot, taskDir, {
      step: step.id,
      result,
      summary,
      artifacts,
      failureClass: result === "FAIL" ? "EMPLOYEE_FAIL" : "",
    });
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
      },
    );
  }

  return { start, stop, isRunning, listRunning, waitForIdle, getJob: (taskId) => jobs.get(taskId) };
}
