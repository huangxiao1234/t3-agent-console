import fs from "node:fs";
import path from "node:path";
import { ensureRegistryInitialized, nowIso, saveRegistry } from "./workspace.mjs";
import { lockPathForRegistry, withFileLock } from "./fs-lock.mjs";

export function createEmployeeRegistry() {
  let registryChain = Promise.resolve();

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

  function normalizeEntry(entry, employeeId, planEmployee) {
    if (!entry.role) entry.role = planEmployee?.name || employeeId;
    if (!entry.role_file) {
      entry.role_file = planEmployee?.role_file || `.agents/roles/${employeeId}.md`;
    }
    if (!entry.threadId && entry.thread_id) entry.threadId = entry.thread_id;
    for (const key of ["threadId", "link", "created_at", "last_used_at", "last_task_id"]) {
      if (entry[key] === undefined) entry[key] = null;
    }
    if (entry.knowledge_mode === undefined) entry.knowledge_mode = "auto";
    if (!Array.isArray(entry.knowledge_dirs)) entry.knowledge_dirs = [];
    if (entry.environmentId === undefined || entry.environmentId === null) entry.environmentId = "";
    if (!Number.isInteger(entry.run_count) || entry.run_count < 0) entry.run_count = 0;
    if (!Array.isArray(entry.archived_threads)) entry.archived_threads = [];
    if (!entry.status) entry.status = entry.threadId ? "active" : "uninitialized";
    return entry;
  }

  function ensureEmployee(registry, employeeId, planEmployee, workspaceRoot, roleFileOverride = "") {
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
        knowledge_mode: entry.knowledge_mode || "auto",
        knowledge_dirs: Array.isArray(entry.knowledge_dirs) ? entry.knowledge_dirs : [],
        environmentId: entry.environmentId || "",
        run_count: Number(entry.run_count) || 0,
        archived_threads: Array.isArray(entry.archived_threads) ? entry.archived_threads : [],
      };
    });
  }

  async function updateEmployeeAfterDispatch(
    workspaceRoot,
    taskId,
    employeeId,
    planEmployee,
    { threadId, link = null, roleFile, role, created, environmentId },
  ) {
    return withRegistryLock(workspaceRoot, () => {
      const registry = ensureRegistryInitialized(workspaceRoot);
      const { entry } = ensureEmployee(registry, employeeId, planEmployee, workspaceRoot, roleFile || "");
      const now = nowIso();
      if (created) {
        entry.role = role || planEmployee?.name || entry.role;
      } else if (!entry.role) {
        entry.role = role || planEmployee?.name || employeeId;
      }
      entry.threadId = threadId;
      if (created && link) entry.link = link;
      if (environmentId !== undefined && environmentId !== null) {
        entry.environmentId = String(environmentId).trim();
      }
      entry.status = "active";
      if (created) entry.created_at = entry.created_at || now;
      entry.run_count = created ? 1 : (Number(entry.run_count) || 0) + 1;
      entry.last_used_at = now;
      entry.last_task_id = taskId;
      saveRegistry(workspaceRoot, registry);
      return entry;
    });
  }

  function readEmployee(workspaceRoot, employeeId, planEmployee = {}) {
    return withRegistryLock(workspaceRoot, () => {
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
        knowledge_mode: entry.knowledge_mode || "auto",
        knowledge_dirs: Array.isArray(entry.knowledge_dirs) ? entry.knowledge_dirs : [],
        environmentId: entry.environmentId || "",
        run_count: Number(entry.run_count) || 0,
        archived_threads: Array.isArray(entry.archived_threads) ? entry.archived_threads : [],
      };
    });
  }

  async function bindEmployeeThread(
    workspaceRoot,
    employeeId,
    { threadId, role = "", roleFile = "", link = null, force = false, knowledgeMode, knowledgeDirs, environmentId } = {},
  ) {
    const id = String(employeeId || "").trim();
    const tid = String(threadId || "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
      throw new Error(`非法员工 ID: ${id}`);
    }
    if (!tid) throw new Error("绑定员工线程必须提供 threadId");
    return withRegistryLock(workspaceRoot, () => {
      const registry = ensureRegistryInitialized(workspaceRoot);
      const existing = registry.employees[id];
      if (existing && typeof existing === "object") {
        const prevThread = existing.threadId || existing.thread_id || "";
        if (prevThread && prevThread !== tid && existing.status === "active" && !force) {
          throw new Error(
            `员工 ${id} 已绑定活跃线程 ${prevThread}；如需替换为 ${tid} 请显式传 force=true（或 --force）`,
          );
        }
      }
      const resolvedRoleFile =
        String(roleFile || "").trim() ||
        existing?.role_file ||
        `.agents/roles/${id}.md`;
      const absRoleFile = path.isAbsolute(resolvedRoleFile)
        ? resolvedRoleFile
        : path.resolve(workspaceRoot, resolvedRoleFile);
      if (!fs.existsSync(absRoleFile)) {
        throw new Error(
          `角色规范文件不存在: ${resolvedRoleFile}（员工 ${id}）。请先创建角色文件或通过 roleFile 指定有效路径`,
        );
      }
      const now = nowIso();
      const entry = {
        role: String(role || "").trim() || existing?.role || id,
        role_file: resolvedRoleFile,
        threadId: tid,
        link: link || (existing?.threadId === tid ? existing.link : null) || null,
        status: "active",
        created_at: existing?.created_at || now,
        last_used_at: now,
        last_task_id: existing?.threadId === tid ? existing?.last_task_id || null : null,
        knowledge_mode:
          knowledgeMode !== undefined
            ? String(knowledgeMode || "auto").trim().toLowerCase()
            : existing?.knowledge_mode || "auto",
        knowledge_dirs: Array.isArray(knowledgeDirs)
          ? knowledgeDirs.map((d) => String(d || "").trim()).filter(Boolean)
          : Array.isArray(existing?.knowledge_dirs)
            ? existing.knowledge_dirs
            : [],
        environmentId:
          environmentId !== undefined
            ? String(environmentId || "").trim()
            : existing?.environmentId || "",
        run_count: existing?.threadId === tid ? Number(existing?.run_count) || 0 : 0,
        archived_threads: Array.isArray(existing?.archived_threads) ? existing.archived_threads : [],
      };
      registry.employees[id] = entry;
      saveRegistry(workspaceRoot, registry);
      return { employee_id: id, ...entry };
    });
  }

  async function retireEmployee(workspaceRoot, employeeId) {
    const id = String(employeeId || "").trim();
    if (!id) throw new Error("必须提供员工 ID");
    return withRegistryLock(workspaceRoot, () => {
      const registry = ensureRegistryInitialized(workspaceRoot);
      const existing = registry.employees[id];
      if (!existing || typeof existing !== "object") {
        throw new Error(`员工不存在: ${id}`);
      }
      normalizeEntry(existing, id, {});
      existing.status = "retired";
      existing.last_used_at = nowIso();
      saveRegistry(workspaceRoot, registry);
      return { employee_id: id, ...existing };
    });
  }

  async function rotateEmployee(workspaceRoot, employeeId, { reason = "manual" } = {}) {
    const id = String(employeeId || "").trim();
    if (!id) throw new Error("必须提供员工 ID");
    return withRegistryLock(workspaceRoot, () => {
      const registry = ensureRegistryInitialized(workspaceRoot);
      const existing = registry.employees[id];
      if (!existing || typeof existing !== "object") {
        throw new Error(`员工不存在: ${id}`);
      }
      normalizeEntry(existing, id, {});
      const prevThreadId = existing.threadId || "";
      const now = nowIso();
      if (prevThreadId) {
        existing.archived_threads = Array.isArray(existing.archived_threads) ? existing.archived_threads : [];
        existing.archived_threads.push({
          threadId: prevThreadId,
          link: existing.link || null,
          environmentId: existing.environmentId || "",
          run_count: Number(existing.run_count) || 0,
          last_task_id: existing.last_task_id || null,
          rotated_at: now,
          reason: String(reason || "manual"),
        });
        if (existing.archived_threads.length > 20) {
          existing.archived_threads = existing.archived_threads.slice(-20);
        }
      }
      existing.threadId = null;
      existing.link = null;
      existing.status = "uninitialized";
      existing.run_count = 0;
      existing.last_task_id = null;
      existing.last_used_at = now;
      saveRegistry(workspaceRoot, registry);
      return {
        employee_id: id,
        archived_thread_id: prevThreadId || null,
        ...existing,
      };
    });
  }

  return {
    getEmployeeSnapshot,
    updateEmployeeAfterDispatch,
    readEmployee,
    bindEmployeeThread,
    retireEmployee,
    rotateEmployee,
  };
}
