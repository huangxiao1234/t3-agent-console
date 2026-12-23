import fs from "node:fs";
import path from "node:path";
import { CONSOLE_ROOT, readJson } from "./workspace.mjs";

export const BUILTIN_TEMPLATES_FILE = path.join(CONSOLE_ROOT, "templates", "plans.json");
const BUILTIN_ROLES_DIR = path.join(CONSOLE_ROOT, "assets", "roles");

export function workspaceCustomTemplatesPath(workspaceRoot) {
  return path.join(workspaceRoot, ".agents", "templates", "plans.json");
}

export function workspaceCustomRolesDir(workspaceRoot) {
  return path.join(workspaceRoot, ".agents", "roles");
}

/**
 * Load built-in templates plus workspace-level custom templates from
 * `<workspace>/.agents/templates/plans.json`. Custom templates are merged by id
 * (custom overrides built-in of the same id) so user additions never require
 * editing the tracked built-in templates file.
 */
export function loadTemplates(workspaceRoot) {
  const builtin = readJson(BUILTIN_TEMPLATES_FILE, "内置模板");
  const templates = Array.isArray(builtin.templates) ? [...builtin.templates] : [];
  const customIds = [];
  let customError = null;
  if (workspaceRoot) {
    const customPath = workspaceCustomTemplatesPath(workspaceRoot);
    if (fs.existsSync(customPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(customPath, "utf8"));
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.templates) ? raw.templates : [];
        for (const item of list) {
          if (!item || typeof item !== "object" || !item.id || !item.plan) continue;
          const idx = templates.findIndex((t) => t.id === item.id);
          if (idx >= 0) templates[idx] = item;
          else templates.push(item);
          customIds.push(item.id);
        }
      } catch (error) {
        customError = `工作区自定义模板无效（${customPath}）: ${error.message}`;
      }
    }
  }
  return {
    ...builtin,
    templates,
    custom_templates: customIds,
    ...(customError ? { custom_templates_error: customError } : {}),
  };
}

export function listRoleFiles(workspaceRoot) {
  const names = new Set();
  for (const dir of [BUILTIN_ROLES_DIR, workspaceRoot ? workspaceCustomRolesDir(workspaceRoot) : ""]) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith(".md")) names.add(name);
    }
  }
  return [...names].sort();
}
