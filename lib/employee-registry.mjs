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
      };
    });
  }

  return { getEmployeeSnapshot, updateEmployeeAfterDispatch, readEmployee };
}
