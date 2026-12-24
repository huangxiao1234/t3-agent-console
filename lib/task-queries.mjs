import fs from "node:fs";
import path from "node:path";
import { activeRunOwner } from "./fs-lock.mjs";
import { readApprovalResume } from "./dispatch-state.mjs";
import { listTaskIds, nowIso, readEvents, readJson, summarizeState, taskStatePath } from "./workspace.mjs";

export function createTaskQueries({ engine, runner, requireTask, workspaceRoot }) {
  const statusCache = new Map();
  const summaryCache = new Map();
  const MAX_CACHE_ENTRIES = 200;
  function cacheSet(cache, key, value) {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
  }

  async function taskDetail(taskId, options = {}) {
    const { root, taskDir, state, statePath } = requireTask(taskId);
    let stat = null;
    try {
      stat = fs.statSync(statePath);
    } catch {
      stat = null;
    }
    const cacheKey = [
      root,
      taskId,
      state.state_version ?? "",
      state.updated_at ?? "",
      state.plan_version ?? "",
      stat?.mtimeMs ?? "",
      stat?.size ?? "",
    ].join("|");
    let status = statusCache.get(cacheKey);
    if (!status) {
      try {
        status = await engine.status(root, taskDir);
        if (status.state_version !== undefined && status.state_version !== (state.state_version ?? 0)) {
          // A writer advanced STATE while Python was starting. Never attach a
          // different revision's ready list to the earlier snapshot.
          if (!options.retried) return taskDetail(taskId, { ...options, retried: true });
          status = { ready: [], warning: "任务正在更新，请刷新" };
        } else {
          cacheSet(statusCache, cacheKey, status);
        }
      } catch (error) {
        status = {
          ready: [],
          warning: `状态引擎读取失败: ${error.message}`,
        };
      }
    }
    const summary = summarizeState(taskId, state);
    let parentWait = null;
    const parentWaitFile = path.join(taskDir, "parent-wait.json");
    if (fs.existsSync(parentWaitFile)) {
      try {
        parentWait = readJson(parentWaitFile, "parent-wait.json");
      } catch {
        parentWait = null;
      }
    }
    const includeEvents = options.includeEvents !== false;
    return {
      task: {
        ...summary,
        ready: status?.ready || [],
        plan_employees: state.plan_employees || {},
        last_error: state.last_error || null,
      },
      state,
      stateVersion: state.state_version ?? 0,
      fetchedAt: nowIso(),
      ready: status?.ready || [],
      ...(includeEvents ? { events: readEvents(root, taskId, 250) } : {}),
      running: runner.isRunning(taskId) || Boolean(activeRunOwner(root, taskId)),
      canStop: runner.isRunning(taskId),
      parent_wait: parentWait,
      pending_resume: state.approval?.pending ? null : readApprovalResume(taskDir),
      workspaceRoot: root,
      warning: status?.warning || null,
    };
  }

  async function listTasks() {
    const root = workspaceRoot();
    const tasks = [];
    for (const taskId of listTaskIds(root)) {
      try {
        const statePath = taskStatePath(root, taskId);
        const stat = fs.statSync(statePath);
        const cacheKey = `${root}|${taskId}|${stat.ino}|${stat.ctimeMs}|${stat.mtimeMs}|${stat.size}`;
        let summary = summaryCache.get(cacheKey);
        if (!summary) {
          const state = readJson(statePath, "STATE.json");
          summary = { ...summarizeState(taskId, state), state_version: state.state_version ?? 0 };
          cacheSet(summaryCache, cacheKey, summary);
        }
        tasks.push({ ...summary, running: runner.isRunning(taskId) || Boolean(activeRunOwner(root, taskId)) });
      } catch {
        // skip unreadable/broken task directories
      }
    }
    tasks.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
    return tasks;
  }

  return { taskDetail, listTasks };
}
