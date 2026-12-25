import { syncTaskEvents } from "./task-events.js";

const ICONS = {
  dashboard:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
  tasks:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4" cy="6" r="1.2" fill="currentColor"/><circle cx="4" cy="12" r="1.2" fill="currentColor"/><circle cx="4" cy="18" r="1.2" fill="currentColor"/></svg>',
  plus:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  users:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.2"/><path d="M2.8 20c.6-3.3 3-5 6.2-5s5.6 1.7 6.2 5"/><path d="M16 5.2a3 3 0 0 1 0 5.6M18.2 15.4c1.8.6 3 2.1 3.4 4.6"/></svg>',
  settings:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.4 1z"/></svg>',
  refresh:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 8 5.5z"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  check:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.3 4.3L19 7"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  alert:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 22 20H2L12 3.5z"/><path d="M12 9.5v4.5"/><circle cx="12" cy="17" r=".8" fill="currentColor" stroke="none"/></svg>',
  file:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>',
  arrowLeft:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M11 18l-6-6 6-6"/></svg>',
  clock:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 1.8"/></svg>',
  branch:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="8" r="2.2"/><path d="M6 7.2v9.6M8.2 7.5c6 0 7.6 1.5 7.6 4.7V10"/></svg>',
  terminal:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 9l3 3-3 3M13 15h4"/></svg>',
  rocket:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15c-1.5-1.5-3-3-3-5.5C9 6 11 3.5 12 2c1 1.5 3 4 3 7.5 0 2.5-1.5 4-3 5.5z"/><path d="M9 13l-3 2.5 1.5 4L10 17M15 13l3 2.5-1.5 4L14 17M12 17v4"/><circle cx="12" cy="9" r="1.2"/></svg>',
  info:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="7.5" r=".9" fill="currentColor" stroke="none"/></svg>',
};

const state = {
  config: null,
  t3Test: null,
  t3Error: null,
  templates: [],
  roles: [],
  tasks: [],
  employees: null,
  taskDetail: null,
  taskDetailError: null,
  taskDetailLastRefresh: null,
  taskEvents: [],
  taskEventsCursor: 0,
  taskEventsTaskId: null,
  route: { name: "dashboard" },
  routeLoading: false,
  pollTimer: null,
  refreshing: false,
  taskFilter: "all",
  noteDrafts: {},
  planDraft: null,
  planPreview: null,
  planPreviewError: null,
  planPreviewTimer: null,
  newTaskMeta: { taskId: "", request: "", maxRetries: 3, autoRun: true },
  newTaskTemplateId: null,
  modal: null,
  settingsResult: null,
  bootstrapNotice: null,
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function icon(name, cls = "") {
  return `<span class="${cls}" data-icon="${name}">${ICONS[name] || ""}</span>`;
}

function fillIcons(root = document) {
  for (const el of $$("[data-icon]", root)) {
    if (!el.dataset.iconFilled) {
      el.innerHTML = ICONS[el.dataset.icon] || "";
      el.dataset.iconFilled = "1";
    }
  }
}

function slugStatus(status) {
  return String(status || "unknown").toLowerCase().replace(/_/g, "-");
}

const TASK_STATUS_LABEL = {
  INIT: "待规划",
  RUNNING: "运行中",
  WAITING_APPROVAL: "等待审批",
  BLOCKED: "已阻塞",
  DONE: "已完成",
};
const STEP_STATUS_LABEL = {
  PENDING: "等待中",
  RUNNING: "执行中",
  PASS: "已通过",
  BLOCKED: "已阻塞",
  SKIPPED: "已跳过",
  FAIL: "失败",
  RESET: "已重置",
  SKIP: "已跳过",
};

function statusBadge(status, map = TASK_STATUS_LABEL) {
  const label = map[status] || status || "未知";
  return `<span class="badge status-${slugStatus(status)}">${esc(label)}</span>`;
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function timeAgo(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const diff = Date.now() - d.getTime();
  if (diff < 0) return fmtTime(iso);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  return fmtTime(iso);
}

function splitLines(text) {
  if (Array.isArray(text)) return text.map((x) => String(x).trim()).filter(Boolean);
  return String(text || "")
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function parseMarkdownLink(link) {
  if (typeof link !== "string") return { label: "", url: "" };
  const m = link.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
  if (m) return { label: m[1], url: m[2] };
  return { label: link, url: "" };
}

function renderThreadLink(link, fallback = "") {
  const { label, url } = parseMarkdownLink(link);
  if (!link) return `<span class="faint">${esc(fallback || "—")}</span>`;
  const text = esc(label || link);
  if (url && (url.startsWith("t3-thread://") || url.startsWith("http"))) {
    return `<a class="thread-link" href="${esc(url)}" title="${esc(url)}">${text}</a>`;
  }
  return `<span class="muted">${text}</span>`;
}

async function api(path, options = {}) {
  const init = { ...options, headers: { ...(options.headers || {}) } };
  if (init.body && typeof init.body !== "string") {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(init.body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (error) {
    throw new Error(`网络请求失败：${error.message}`);
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    throw new Error(data?.error || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

function toast(message, kind = "info", timeout = 3600) {
  const root = $("#toast-root");
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity .2s ease";
    setTimeout(() => el.remove(), 220);
  }, timeout);
}

function parseRoute() {
  const raw = (location.hash || "#/dashboard").replace(/^#/, "");
  const [pathPart, queryPart] = raw.split("?");
  const query = new URLSearchParams(queryPart || "");
  const segs = pathPart.split("/").filter(Boolean);
  if (!segs.length || segs[0] === "dashboard") return { name: "dashboard" };
  if (segs[0] === "tasks") return { name: "tasks" };
  if (segs[0] === "task" && segs[1]) return { name: "task", id: decodeURIComponent(segs[1]) };
  if (segs[0] === "new") return { name: "new", templateId: query.get("template") };
  if (segs[0] === "employees") return { name: "employees" };
  if (segs[0] === "settings") return { name: "settings" };
  return { name: "dashboard" };
}

const ROUTE_TITLES = {
  dashboard: "协作总览",
  tasks: "任务列表",
  task: "任务详情",
  new: "新建任务",
  employees: "员工线程",
  settings: "连接设置",
};

function closeModal() {
  state.modal = null;
  const root = $("#modal-root");
  root.classList.add("hidden");
  root.innerHTML = "";
}

function showModal(html, { size = "" } = {}) {
  const root = $("#modal-root");
  root.innerHTML = `<div class="modal-backdrop" data-modal-close></div><div class="modal ${size}">${html}</div>`;
  root.classList.remove("hidden");
  fillIcons(root);
}

function renderChrome() {
  const route = state.route;
  for (const item of $$(".nav-item")) {
    const r = item.dataset.route;
    const active =
      r === route.name || (route.name === "task" && r === "tasks");
    item.classList.toggle("active", active);
  }
  const title = ROUTE_TITLES[route.name] || "中控台";
  const crumb = $("#breadcrumb");
  if (crumb) {
    crumb.innerHTML = `<span class="crumb-muted">中控台</span><span class="crumb-sep">/</span><span class="crumb-current">${esc(title)}${route.name === "task" && route.id ? ` · ${esc(route.id)}` : ""}</span>`;
  }

  const badge = $("#nav-running-badge");
  if (badge) {
    const runningCount = (state.tasks || []).filter((t) => t.running || t.status === "RUNNING").length;
    if (runningCount > 0) {
      badge.hidden = false;
      badge.textContent = String(runningCount);
    } else {
      badge.hidden = true;
    }
  }

  const dot = $("#conn-dot");
  const label = $("#conn-label");
  const ws = $("#conn-workspace");
  const cfg = state.config;
  if (dot && label && ws && cfg) {
    dot.className = "status-dot";
    if (cfg.mode === "mock") {
      dot.classList.add("mock");
      label.textContent = "演示模式 · 本地模拟";
    } else if (state.t3Test?.ok) {
      dot.classList.add("ok");
      label.textContent = `T3 Code 已连接${state.t3Test.serverVersion ? ` · v${state.t3Test.serverVersion}` : ""}`;
    } else if (cfg.t3.configured && state.t3Error) {
      dot.classList.add("err");
      label.textContent = "T3 连接失败";
    } else if (cfg.t3.configured) {
      dot.classList.add("warn");
      label.textContent = "T3 已配置（待测试）";
    } else {
      dot.classList.add("err");
      label.textContent = "未连接 T3 Code";
    }
    ws.textContent = cfg.workspaceRoot || "—";
    ws.title = cfg.workspaceRoot || "";
  }
  const connCard = $("#sidebar-conn");
  if (connCard) {
    connCard.title = state.t3Error || (cfg?.t3 ? `${cfg.t3.endpoint} · ${cfg.t3.tokenHint}` : "");
  }
}

function setPageBoot() {
  fillIcons();
}

/* ---------- Data loading ---------- */
async function reloadConfigAndT3() {
  try {
    state.config = await api("/api/config");
  } catch (error) {
    toast(`读取配置失败：${error.message}`, "error");
    return;
  }
  state.t3Test = null;
  state.t3Error = null;
  if (state.config.mode === "t3" && state.config.t3.configured) {
    try {
      state.t3Test = await api("/api/t3/test", { method: "POST" });
    } catch (error) {
      state.t3Error = error.message;
    }
  }
}

async function loadTemplates() {
  if (state.templates.length) return;
  try {
    const data = await api("/api/templates");
    state.templates = data.templates || [];
    state.roles = data.roles || [];
  } catch (error) {
    toast(`读取模板失败：${error.message}`, "error");
  }
}

async function refreshRouteData() {
  const route = state.route;
  if (route.name === "dashboard" || route.name === "tasks") {
    const [tasksRes, empRes] = await Promise.all([
      api("/api/tasks"),
      api("/api/employees").catch(() => null),
    ]);
    state.tasks = tasksRes.tasks || [];
    if (empRes) state.employees = empRes;
  } else if (route.name === "task") {
    try {
      const detail = await api(`/api/tasks/${encodeURIComponent(route.id)}?includeEvents=0`);
      const events = await syncTaskEvents(state, api, route.id);
      detail.events = events;
      state.taskDetail = detail;
      state.taskDetailLastRefresh = detail.fetchedAt || new Date().toISOString();
      state.taskDetailError = null;
    } catch (error) {
      state.taskDetailError = error.message;
      state.taskDetail = null;
      state.taskEvents = [];
      state.taskEventsCursor = 0;
      state.taskEventsTaskId = null;
    }
    api("/api/tasks")
      .then((res) => {
        state.tasks = res.tasks || [];
        renderChrome();
      })
      .catch(() => {});
  } else if (route.name === "employees") {
    state.employees = await api("/api/employees");
  } else if (route.name === "new") {
    await loadTemplates();
    ensurePlanDraft(route.templateId);
  }
}

function ensurePlanDraft(templateId) {
  if (state.planDraft && !templateId) return;
  if (templateId && state.newTaskTemplateId === templateId && state.planDraft) return;
  if (templateId) {
    const tpl = state.templates.find((t) => t.id === templateId);
    if (tpl) {
      state.planDraft = templateToDraft(tpl);
      state.newTaskTemplateId = tpl.id;
      return;
    }
  }
  if (!state.planDraft) {
    const tpl = state.templates[0];
    state.planDraft = tpl ? templateToDraft(tpl) : blankDraft();
    state.newTaskTemplateId = tpl ? tpl.id : "blank";
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function templateToDraft(tpl) {
  const plan = tpl.plan || {};
  const employees = Object.entries(plan.employees || {}).map(([id, meta]) => ({
    id,
    name: meta.name || id,
    role_file: meta.role_file || `.agents/roles/${id}.md`,
  }));
  const steps = (plan.steps || []).map((s) => ({
    id: s.id,
    title: s.title || s.id,
    employee: s.employee,
    depends_on: Array.isArray(s.depends_on) ? [...s.depends_on] : [],
    instructions: s.instructions || "",
    inputs: Array.isArray(s.inputs) ? [...s.inputs] : [],
    outputs: Array.isArray(s.outputs) ? [...s.outputs] : [],
    acceptance: Array.isArray(s.acceptance) ? [...s.acceptance] : [],
    max_retries: s.max_retries,
    context_policy: s.context_policy && s.context_policy !== "auto" ? s.context_policy : "",
    role_file: s.role_file || "",
    output_policy: s.output_policy || "",
  }));
  return { employees, steps, templateId: tpl.id };
}

function blankDraft() {
  return {
    templateId: "blank",
    employees: [{ id: "implementer", name: "实现工程师", role_file: ".agents/roles/implementer.md" }],
    steps: [
      {
        id: "implement",
        title: "实现需求",
        employee: "implementer",
        depends_on: [],
        instructions: "",
        inputs: ["用户需求"],
        outputs: [".agent-flow/<task_id>/handoffs/implement.md"],
        acceptance: ["相关测试通过并写入交接文档"],
        max_retries: 2,
        context_policy: "",
      },
    ],
  };
}

/* ---------- Routing / polling ---------- */
async function handleRoute() {
  state.route = parseRoute();
  state.taskDetailError = null;
  stopPolling();
  if (state.route.name === "new" && state.route.templateId) {
    state.newTaskTemplateId = null;
    state.planDraft = null;
  }
  try {
    await refreshRouteData();
  } catch (error) {
    toast(error.message, "error");
  }
  render();
  startPolling();
  if (state.route.name === "task") pollTask(true);
}

function scheduleTaskPoll() {
  if (state.route.name !== "task") return;
  const status = state.taskDetail?.task?.status;
  const terminal = ["DONE", "BLOCKED", "WAITING_APPROVAL"].includes(status);
  const delay = terminal ? 8000 : 1500;
  state.pollTimer = setTimeout(async () => {
    if (state.route.name !== "task") return;
    await pollTask();
    if (state.route.name === "task") scheduleTaskPoll();
  }, delay);
}

function startPolling() {
  stopPolling();
  const route = state.route;
  if (route.name === "task") {
    scheduleTaskPoll();
  } else if (["dashboard", "tasks", "employees"].includes(route.name)) {
    state.pollTimer = setInterval(() => pollLists(), 2500);
  }
}

function stopPolling() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    clearInterval(state.pollTimer);
  }
  state.pollTimer = null;
}

function isFormFocused() {
  const el = document.activeElement;
  if (!el || !el.closest) return false;
  return Boolean(
    el.closest("#view") && ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName),
  );
}

async function pollLists() {
  if (state.refreshing || document.hidden) return;
  if (!["dashboard", "tasks", "employees"].includes(state.route.name)) return;
  state.refreshing = true;
  try {
    if (state.route.name === "employees") {
      state.employees = await api("/api/employees");
    } else {
      const [tasksRes, empRes] = await Promise.all([
        api("/api/tasks"),
        state.route.name === "dashboard" ? api("/api/employees").catch(() => null) : Promise.resolve(null),
      ]);
      state.tasks = tasksRes.tasks || [];
      if (empRes) state.employees = empRes;
    }
    if (!isFormFocused()) render();
  } catch {
    // silent polling failure; explicit refresh shows toast
  } finally {
    state.refreshing = false;
  }
}

async function pollTask(force = false) {
  if (state.route.name !== "task") return;
  if (state.refreshing || document.hidden) return;
  const taskId = state.route.id;
  state.refreshing = true;
  try {
    const detail = await api(`/api/tasks/${encodeURIComponent(taskId)}?includeEvents=0`);
    if (state.route.name !== "task" || state.route.id !== taskId) return;
    const events = await syncTaskEvents(state, api, taskId);
    if (state.route.name !== "task" || state.route.id !== taskId) return;
    detail.events = events;
    state.taskDetail = detail;
    state.taskDetailLastRefresh = detail.fetchedAt || new Date().toISOString();
    state.taskDetailError = null;
    if (force || !isFormFocused()) {
      renderTaskDetailPage();
      renderChrome();
    }
  } catch (error) {
    if (force || !state.taskDetail) {
      state.taskDetailError = error.message;
      renderTaskDetailPage();
    }
  } finally {
    state.refreshing = false;
  }
}

async function refreshCurrent(showToast = true) {
  if (state.refreshing) return;
  state.refreshing = true;
  try {
    if (state.route.name === "settings" || state.route.name === "dashboard" || state.route.name === "task") {
      await reloadConfigAndT3();
    }
    await refreshRouteData();
    render();
    if (showToast) toast("已刷新", "success", 1600);
  } catch (error) {
    if (showToast) toast(error.message, "error");
  } finally {
    state.refreshing = false;
  }
}

/* ---------- Render entry ---------- */
function render() {
  renderChrome();
  const view = $("#view");
  view.oninput = null;
  view.onchange = null;
  view.onfocusin = null;
  switch (state.route.name) {
    case "dashboard":
      view.innerHTML = renderDashboardPage();
      break;
    case "tasks":
      view.innerHTML = renderTasksPage();
      break;
    case "new":
      view.innerHTML = renderNewTaskPage();
      bindNewTaskEvents();
      updateNewTaskPreview();
      break;
    case "task":
      renderTaskDetailPage();
      break;
    case "employees":
      view.innerHTML = renderEmployeesPage();
      break;
    case "settings":
      view.innerHTML = renderSettingsPage();
      bindSettingsEvents();
      break;
    default:
      view.innerHTML = renderDashboardPage();
  }
  fillIcons(view);
  fillIcons(document);
  drawAllDags();
  requestAnimationFrame(() => drawAllDags());
}

/* ---------- Dashboard / Tasks / Employees ---------- */
function taskRowHtml(task) {
  const counts = task.counts || {};
  const progressClass = task.status === "DONE" ? "done" : task.status === "BLOCKED" ? "blocked" : "";
  const runningMark = task.running ? " · 自动推进中" : "";
  return `
    <a class="task-row" href="#/task/${encodeURIComponent(task.id)}">
      <div class="task-row-main">
        <div class="task-row-top">
          <span class="task-id">${esc(task.id)}</span>
          ${statusBadge(task.status)}
          ${task.approval?.pending ? '<span class="chip accent">待审批</span>' : ""}
          ${task.running ? '<span class="chip accent">自动推进中</span>' : ""}
        </div>
        <div class="task-req">${esc(task.request || "（无需求描述）")}</div>
        <div class="task-meta-line">
          <span>${icon("clock")} 更新于 ${esc(timeAgo(task.updated_at))}</span>
          <span>${counts.pass || 0}/${counts.total || 0} 步通过</span>
          ${counts.blocked ? `<span style="color:var(--red)">${counts.blocked} 步阻塞</span>` : ""}
          <span>计划 v${task.plan_version || 0}${runningMark}</span>
        </div>
      </div>
      <div class="task-row-right">
        <div class="task-progress-box">
          <div class="task-progress-top">
            <span>进度</span>
            <span>${task.progress || 0}%</span>
          </div>
          <div class="progress"><div class="progress-fill ${progressClass}" style="width:${task.progress || 0}%"></div></div>
        </div>
      </div>
    </a>`;
}

function renderDashboardPage() {
  const tasks = state.tasks || [];
  const employees = state.employees?.employees || [];
  const runningCount = tasks.filter((t) => t.running || t.status === "RUNNING").length;
  const waiting = tasks.filter((t) => t.status === "WAITING_APPROVAL").length;
  const blocked = tasks.filter((t) => t.status === "BLOCKED").length;
  const done = tasks.filter((t) => t.status === "DONE").length;
  const activeEmployees = employees.filter((e) => e.status === "active").length;
  const activeTasks = tasks.filter((t) => ["RUNNING", "WAITING_APPROVAL", "BLOCKED"].includes(t.status) || t.running).slice(0, 5);
  const recentTasks = tasks.slice(0, 6);
  const cfg = state.config;

  let connBanner = "";
  if (cfg?.mode === "mock") {
    connBanner = `<div class="banner info">${icon("info")}<div><div class="banner-title">当前为本地演示模拟模式</div><div class="banner-text">不会调用真实 T3 Code 线程；适合快速体验工作流与界面。切换到“连接设置”可改为 T3 Code 真实线程模式。</div></div><div class="banner-actions"><a class="btn sm ghost" href="#/settings">连接设置</a></div></div>`;
  } else if (cfg && !cfg.t3.configured) {
    connBanner = `<div class="banner warn">${icon("alert")}<div><div class="banner-title">尚未配置 T3 Code MCP Token</div><div class="banner-text">请从带 T3 Code 环境变量的终端启动控制台，或在“连接设置”中填写 Token / 切换演示模式。</div></div><div class="banner-actions"><a class="btn sm primary" href="#/settings">去设置</a></div></div>`;
  } else if (state.t3Error) {
    connBanner = `<div class="banner error">${icon("alert")}<div><div class="banner-title">T3 Code 连接失败</div><div class="banner-text">${esc(state.t3Error)}</div></div><div class="banner-actions"><a class="btn sm ghost" href="#/settings">检查设置</a></div></div>`;
  }

  const templateCards = (state.templates || [])
    .map(
      (tpl) => `
      <div class="template-card">
        <div class="template-name">${esc(tpl.name)}</div>
        <div class="template-desc">${esc(tpl.description || "")}</div>
        <div class="template-foot">
          <span class="chip">${Object.keys(tpl.plan?.employees || {}).length} 员工 · ${(tpl.plan?.steps || []).length} 步骤</span>
          <a class="btn sm primary" href="#/new?template=${encodeURIComponent(tpl.id)}">使用模板</a>
        </div>
      </div>`,
    )
    .join("");

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">协作总览</h1>
        <p class="page-sub">编排器决定员工数量与依赖 DAG，员工线程长期复用；长内容落盘交接，关键状态实时可见。</p>
      </div>
      <div class="head-actions">
        <button class="btn primary" data-action="new-task">${icon("plus")} 新建任务</button>
      </div>
    </div>
    ${connBanner}
    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-top"><span>全部任务</span><span class="stat-icon">${icon("tasks")}</span></div>
        <div class="stat-value">${tasks.length}</div>
        <div class="stat-label">工作区累计任务</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>运行中</span><span class="stat-icon green">${icon("play")}</span></div>
        <div class="stat-value">${runningCount}</div>
        <div class="stat-label">RUNNING / 自动推进</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>等待审批</span><span class="stat-icon amber">${icon("clock")}</span></div>
        <div class="stat-value">${waiting}</div>
        <div class="stat-label">需要你批准或拒绝</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>已阻塞</span><span class="stat-icon red">${icon("alert")}</span></div>
        <div class="stat-value">${blocked}</div>
        <div class="stat-label">需人工重置或调整计划</div>
      </div>
      <div class="stat-card">
        <div class="stat-top"><span>已完成 / 员工</span><span class="stat-icon purple">${icon("check")}</span></div>
        <div class="stat-value">${done} <span style="font-size:15px;color:var(--muted);font-weight:600">/ ${activeEmployees}</span></div>
        <div class="stat-label">DONE 任务 / active 线程</div>
      </div>
    </div>

    <div class="dash-grid" style="margin-top:22px">
      <div>
        <div class="section-head">
          <h2 class="section-title">进行中的任务 <span class="count">${activeTasks.length}</span></h2>
          <a class="btn sm ghost" href="#/tasks">全部任务</a>
        </div>
        <div class="panel">
          <div class="panel-body" style="padding-top:16px">
            ${activeTasks.length ? `<div class="task-list">${activeTasks.map(taskRowHtml).join("")}</div>` : `<div class="empty-state"><div class="empty-icon">${icon("rocket")}</div><div class="empty-title">还没有进行中的任务</div><div class="empty-sub">用一个模板创建任务，编排器会自动复用/创建员工线程并推进依赖步骤。</div><a class="btn primary sm" href="#/new">新建第一个任务</a></div>`}
          </div>
        </div>

        <div class="section-head">
          <h2 class="section-title">快速开始模板</h2>
          <a class="btn sm ghost" href="#/new">自定义计划</a>
        </div>
        <div class="template-grid">${templateCards || '<div class="empty-state">模板加载失败</div>'}</div>
      </div>

      <div>
        <div class="panel">
          <div class="panel-head">
            <div>
              <div class="panel-title">${icon("branch")} 最近任务</div>
              <div class="panel-sub">点击查看 DAG、步骤回传与自动化日志</div>
            </div>
          </div>
          <div class="panel-body">
            ${recentTasks.length ? `<div class="task-list">${recentTasks.map((t) => `<a class="task-row" href="#/task/${encodeURIComponent(t.id)}" style="padding:10px 11px"><div class="task-row-main"><div class="task-row-top"><span class="task-id">${esc(t.id)}</span>${statusBadge(t.status)}</div><div class="task-meta-line" style="margin-top:4px"><span>${esc(timeAgo(t.updated_at))}</span><span>${t.counts?.pass || 0}/${t.counts?.total || 0} 步</span></div></div></a>`).join("")}</div>` : `<div class="empty-state"><div class="empty-sub" style="margin:0">暂无任务记录</div></div>`}
          </div>
        </div>
        <div class="panel" style="margin-top:14px">
          <div class="panel-head">
            <div>
              <div class="panel-title">${icon("info")} 工作区</div>
              <div class="panel-sub">运行期文件保存在 .agent-flow/，不会入库</div>
            </div>
          </div>
          <div class="panel-body">
            <dl class="kv-list">
              <dt>工作目录</dt><dd class="mono">${esc(cfg?.workspaceRoot || "—")}</dd>
              <dt>执行模式</dt><dd>${cfg?.mode === "mock" ? "本地演示模拟 (mock)" : "T3 Code 真实线程 (t3)"}</dd>
              <dt>T3 MCP</dt><dd>${cfg?.t3?.configured ? `${esc(cfg.t3.endpoint)}（${esc(cfg.t3.tokenSource)}）` : "未配置"}</dd>
              <dt>员工线程</dt><dd>${activeEmployees} 个 active / 共 ${employees.length} 个</dd>
            </dl>
            <div class="preview-actions">
              <button class="btn sm ghost" data-action="bootstrap-workspace">${icon("file")} 初始化示例角色与模板</button>
              <a class="btn sm ghost" href="#/employees">${icon("users")} 查看员工线程</a>
            </div>
          </div>
        </div>
      </div>
    </div>`;
}

function renderTasksPage() {
  const tasks = state.tasks || [];
  const filter = state.taskFilter;
  const filters = [
    ["all", "全部"],
    ["running", "运行中"],
    ["waiting", "等待审批"],
    ["blocked", "已阻塞"],
    ["done", "已完成"],
  ];
  const filtered = tasks.filter((t) => {
    if (filter === "all") return true;
    if (filter === "running") return t.status === "RUNNING" || t.running;
    if (filter === "waiting") return t.status === "WAITING_APPROVAL";
    if (filter === "blocked") return t.status === "BLOCKED";
    if (filter === "done") return t.status === "DONE";
    return true;
  });
  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">任务列表</h1>
        <p class="page-sub">查看所有任务的状态、进度与阻塞情况；点击任务进入 DAG 与步骤详情。</p>
      </div>
      <div class="head-actions">
        <button class="btn primary" data-action="new-task">${icon("plus")} 新建任务</button>
      </div>
    </div>
    <div class="inline-row" style="margin-bottom:16px">
      <div class="template-chips">
        ${filters.map(([key, label]) => `<button class="tpl-chip ${filter === key ? "active" : ""}" data-action="filter-tasks" data-filter="${key}">${label}<span style="opacity:.65">${key === "all" ? tasks.length : tasks.filter((t) => (key === "running" ? t.status === "RUNNING" || t.running : key === "waiting" ? t.status === "WAITING_APPROVAL" : key === "blocked" ? t.status === "BLOCKED" : t.status === "DONE")).length}</span></button>`).join("")}
      </div>
    </div>
    ${filtered.length ? `<div class="task-list">${filtered.map(taskRowHtml).join("")}</div>` : `<div class="empty-state"><div class="empty-icon">${icon("tasks")}</div><div class="empty-title">没有符合条件的任务</div><div class="empty-sub">换一个筛选条件，或新建任务开始协作。</div><a class="btn primary sm" href="#/new">新建任务</a></div>`}`;
}

function renderEmployeesPage() {
  const data = state.employees;
  if (!data) {
    return `<div class="page-head"><div><h1 class="page-title">员工线程</h1></div></div><div class="skeleton"></div>`;
  }
  const employees = data.employees || [];
  const validation = data.validation || { valid: true, errors: [] };
  const cfg = state.config;
  const invalidBanner = validation.valid
    ? ""
    : `<div class="banner error">${icon("alert")}<div><div class="banner-title">注册表校验未通过</div><div class="banner-text">${esc((validation.errors || []).join("；"))}</div></div></div>`;
  const modeBanner =
    cfg?.mode === "mock"
      ? `<div class="banner info">${icon("info")}<div><div class="banner-title">演示模拟模式</div><div class="banner-text">当前员工线程为控制台内置模拟线程（mock），不会在 T3 Code 中创建真实线程。切换到 T3 Code 模式后会使用真实 t3_thread_launch / t3_thread_send。</div></div></div>`
      : "";
  const cards = employees
    .map(
      (emp) => `
      <div class="employee-card">
        <div class="employee-top">
          <div>
            <div class="employee-id">${esc(emp.employee_id)}</div>
            <div class="employee-role">${esc(emp.role || emp.employee_id)}</div>
          </div>
          ${statusBadge(emp.status, { uninitialized: "未初始化", active: "活跃", retired: "已退役" })}
        </div>
        <dl class="employee-kv">
          <dt>角色规范</dt><dd class="mono">${esc(emp.role_file || "—")}</dd>
          <dt>线程</dt><dd>${renderThreadLink(emp.link, emp.threadId || "尚未创建")}</dd>
          <dt>最近任务</dt><dd>${emp.last_task_id ? `<a class="thread-link mono" href="#/task/${encodeURIComponent(emp.last_task_id)}">${esc(emp.last_task_id)}</a>` : "—"}</dd>
          <dt>最近使用</dt><dd>${esc(emp.last_used_at ? `${fmtTime(emp.last_used_at)}（${timeAgo(emp.last_used_at)}）` : "—")}</dd>
          <dt>创建时间</dt><dd>${esc(emp.created_at ? fmtTime(emp.created_at) : "—")}</dd>
        </dl>
      </div>`,
    )
    .join("");

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">员工线程</h1>
        <p class="page-sub">每个员工对应一条可长期复用的线程：首次委派用 <code>t3_thread_launch</code> 建档，之后通过 <code>t3_thread_send</code> 复用（新任务 <code>freshContext: true</code>，同任务后续步骤 <code>false</code>）。</p>
      </div>
      <div class="head-actions">
        <button class="btn ghost" data-action="refresh">${icon("refresh")} 刷新</button>
        <button class="btn primary" data-action="bootstrap-workspace">${icon("file")} 初始化示例角色</button>
      </div>
    </div>
    ${invalidBanner}${modeBanner}
    ${
      employees.length
        ? `<div class="inline-row" style="margin-bottom:14px"><span class="chip mono">${esc(data.registryPath || ".agent-flow/employees.json")}</span><span class="chip">${employees.length} 个员工</span><span class="chip">更新于 ${esc(data.updated_at ? timeAgo(data.updated_at) : "—")}</span></div><div class="employee-grid">${cards}</div>`
        : `<div class="banner info">${icon("info")}<div><div class="banner-title">尚未初始化员工注册表</div><div class="banner-text">运行任务或点击“初始化示例角色”后会创建 .agent-flow/employees.json 与 .agents/roles/ 下的示例角色规范。</div></div><div class="banner-actions"><button class="btn sm primary" data-action="bootstrap-workspace">初始化示例角色与模板</button></div></div><div class="empty-state"><div class="empty-icon">${icon("users")}</div><div class="empty-title">还没有员工线程</div><div class="empty-sub">新建并运行一个任务后，员工线程会自动出现在这里。</div><a class="btn primary sm" href="#/new">新建任务</a></div>`
    }`;
}

/* ---------- Task detail ---------- */
function renderTaskDetailPage() {
  const view = $("#view");
  if (state.taskDetailError && !state.taskDetail) {
    view.innerHTML = `
      <a class="back-link" href="#/tasks">${icon("arrowLeft")} 返回任务列表</a>
      <div class="banner error">${icon("alert")}<div><div class="banner-title">无法读取任务</div><div class="banner-text">${esc(state.taskDetailError)}</div></div><div class="banner-actions"><a class="btn sm ghost" href="#/tasks">返回任务列表</a></div></div>`;
    fillIcons(view);
    return;
  }
  const detail = state.taskDetail;
  if (!detail) {
    view.innerHTML = `<div class="skeleton" style="height:120px;margin-bottom:14px"></div><div class="skeleton" style="height:260px;margin-bottom:14px"></div><div class="skeleton" style="height:200px"></div>`;
    return;
  }
  const task = detail.task;
  const stateObj = detail.state;
  const steps = stateObj.steps || [];
  const root = stateObj;
  const total = steps.length;
  const passCount = steps.filter((s) => s.status === "PASS" || s.status === "SKIPPED").length;
  const retries = steps.reduce((sum, s) => sum + (s.retry_count || 0), 0);
  const maxRetries = steps.reduce((sum, s) => sum + (s.max_retries || 0), 0);
  const running = Boolean(detail.running);
  const canRun = ["RUNNING"].includes(task.status) && !running;
  const approval = stateObj.approval || {};
  const noteKey = task.id;
  const noteValue = state.noteDrafts[noteKey] || "";

  const approvalHtml = approval.pending
    ? `<div class="approval-box">
        <div class="approval-title">${icon("alert")} 需要你的审批${approval.step ? `（步骤 ${esc(approval.step)}）` : ""}</div>
        <div class="approval-reason">${esc(approval.reason || "员工返回 BLOCKED，等待人工决策")}</div>
        <div class="approval-controls">
          <textarea class="input" rows="2" placeholder="审批备注（可选，例如：同意修改，仅限目录 X）" data-approval-note="${esc(noteKey)}">${esc(noteValue)}</textarea>
          <button class="btn success" data-action="approval" data-decision="approved" data-task="${esc(task.id)}">${icon("check")} 批准并继续</button>
          <button class="btn danger" data-action="approval" data-decision="rejected" data-task="${esc(task.id)}">${icon("x")} 拒绝并阻塞</button>
        </div>
      </div>`
    : "";

  const errorHtml = task.last_error
    ? `<div class="banner ${task.status === "BLOCKED" ? "error" : "warn"}">${icon("alert")}<div><div class="banner-title">${task.status === "BLOCKED" ? "任务已阻塞" : "最近错误/提示"}</div><div class="banner-text">${esc(task.last_error)}</div></div></div>`
    : "";

  const warningHtml = detail.warning
    ? `<div class="banner warn">${icon("alert")}<div><div class="banner-title">提示</div><div class="banner-text">${esc(detail.warning)}</div></div></div>`
    : "";

  const pendingResume = detail.pending_resume;
  const pendingResumeMessage = pendingResume
    ? pendingResume.status === "sent"
      ? `已向员工发送恢复指令，等待步骤 ${pendingResume.step_id} 回传`
      : pendingResume.status === "sending"
        ? `步骤 ${pendingResume.step_id} 的恢复指令发送状态待核对，请检查员工线程`
        : `等待自动发送步骤 ${pendingResume.step_id} 的恢复指令${pendingResume.last_error ? `（上次失败：${pendingResume.last_error}）` : ""}`
    : "";
  const pendingResumeHtml = pendingResume
    ? `<div class="banner warn">${icon("alert")}<div><div class="banner-title">审批已批准</div><div class="banner-text">${esc(pendingResumeMessage)}</div></div></div>`
    : "";

  const stepCards = steps
    .map((step, idx) => {
      const outputs = step.outputs || [];
      const artifacts = step.artifacts || [];
      const acceptance = step.acceptance || [];
      const inputs = step.inputs || [];
      const deps = step.depends_on || [];
      const canReset = task.status !== "DONE" || true;
      return `
        <div class="step-card" id="step-card-${esc(step.id)}" data-step-card="${esc(step.id)}">
          <div class="step-head" data-action="toggle-step" data-step="${esc(step.id)}">
            <div class="step-index">${idx + 1}</div>
            <div class="step-title-wrap">
              <div class="step-id-line">
                <span class="step-id">${esc(step.id)}</span>
                ${statusBadge(step.status, STEP_STATUS_LABEL)}
                <span class="chip">员工 ${esc(step.employee)}</span>
                ${deps.length ? deps.map((d) => `<span class="chip mono">依赖 ${esc(d)}</span>`).join("") : '<span class="chip">无依赖</span>'}
              </div>
              <div class="step-title">${esc(step.title || step.id)}</div>
              <div class="step-try">第 ${step.attempt || 0} 次尝试 · 重试 ${step.retry_count || 0}/${step.max_retries ?? 0}${step.last_result ? ` · 上次结果 ${esc(step.last_result)}` : ""}${step.failure_class ? ` · 失败分类 ${esc(step.failure_class)}` : ""}</div>
            </div>
            ${canReset ? `<button class="btn sm ghost" data-action="open-reset" data-step="${esc(step.id)}" title="重置步骤（可级联重置下游）">${icon("refresh")} 重置</button>` : ""}
          </div>
          <div class="step-body">
            ${step.instructions ? `<div class="step-section"><div class="step-section-label">步骤指令</div><div class="step-text">${esc(step.instructions)}</div></div>` : ""}
            ${inputs.length ? `<div class="step-section"><div class="step-section-label">输入 / 上游产物</div><div class="artifact-list">${inputs.map((x) => `<span class="chip mono">${esc(x)}</span>`).join("")}</div></div>` : ""}
            ${acceptance.length ? `<div class="step-section"><div class="step-section-label">验收标准</div><ul class="acceptance-list">${acceptance.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}
            ${outputs.length ? `<div class="step-section"><div class="step-section-label">期望输出</div><div class="artifact-list">${outputs.map((p) => `<button class="artifact-btn" data-action="view-file" data-path="${esc(p)}">${icon("file")} ${esc(p)}</button>`).join("")}</div></div>` : ""}
            ${artifacts.length ? `<div class="step-section"><div class="step-section-label">已登记产物</div><div class="artifact-list">${artifacts.map((p) => `<button class="artifact-btn" data-action="view-file" data-path="${esc(p)}">${icon("file")} ${esc(p)}</button>`).join("")}</div></div>` : ""}
            ${step.summary ? `<div class="step-section"><div class="step-section-label">最近回传 / 摘要</div><div class="summary-box">${esc(step.summary)}</div></div>` : ""}
            <div class="step-footer">
              <div class="inline-row">
                ${step.started_at ? `<span class="chip mono">开始 ${esc(timeAgo(step.started_at))}</span>` : ""}
                ${step.finished_at ? `<span class="chip mono">结束 ${esc(timeAgo(step.finished_at))}</span>` : ""}
                ${step.status === "BLOCKED" ? `<span class="chip" style="color:#fda4af">需要重置或调整计划</span>` : ""}
              </div>
              <div class="inline-row">
                <button class="btn sm ghost" data-action="open-reset" data-step="${esc(step.id)}">${icon("refresh")} 重置此步骤</button>
              </div>
            </div>
          </div>
        </div>`;
    })
    .join("");

  const history = [...(stateObj.history || [])].reverse();
  const historyHtml = history.length
    ? `<div class="timeline">${history
        .slice(0, 80)
        .map((h) => {
          const res = String(h.result || "").toLowerCase();
          const dotClass = res === "pass" ? "pass" : res === "fail" || res === "blocked" ? "fail" : res === "reset" ? "reset" : res === "skip" ? "skip" : "";
          return `<div class="timeline-item">
            <span class="timeline-dot ${dotClass}"></span>
            <div class="timeline-main">
              <div class="timeline-top">
                <span class="timeline-step">${esc(h.step_id || "—")}</span>
                ${statusBadge(h.result || "—", { PASS: "通过", FAIL: "失败", BLOCKED: "阻塞", RESET: "重置", SKIP: "跳过" })}
                <span class="chip">员工 ${esc(h.employee || "—")}</span>
                ${h.retry_count !== undefined ? `<span class="chip">重试 ${h.retry_count}</span>` : ""}
                <span class="timeline-time">${esc(timeAgo(h.recorded_at))}</span>
              </div>
              ${h.summary ? `<div class="timeline-summary">${esc(h.summary)}</div>` : ""}
              ${h.artifacts?.length ? `<div class="artifact-list" style="margin-top:6px">${h.artifacts.map((p) => `<button class="artifact-btn" data-action="view-file" data-path="${esc(p)}">${icon("file")} ${esc(p)}</button>`).join("")}</div>` : ""}
            </div>
          </div>`;
        })
        .join("")}</div>`
    : `<div class="empty-state"><div class="empty-sub" style="margin:0">还没有执行历史</div></div>`;

  const events = detail.events || [];
  const eventsHtml = events.length
    ? `<div class="event-log" id="event-log">${events
        .map((e) => {
          const time = e.ts ? new Date(e.ts).toLocaleTimeString("zh-CN", { hour12: false }) : "--:--:--";
          return `<div class="event-row"><span class="event-time">${esc(time)}</span><span class="event-dot ${esc(e.level || "info")}"></span><span class="event-msg">${esc(e.message || "")}</span></div>`;
        })
        .join("")}</div>`
    : `<div class="empty-state"><div class="empty-sub" style="margin:0">还没有自动化日志</div></div>`;

  const runLabel = running ? "自动推进中…" : task.status === "WAITING_APPROVAL" ? "等待审批" : "开始 / 继续自动推进";
  const runDisabled = !canRun || task.status === "WAITING_APPROVAL" || task.status === "DONE" || task.status === "BLOCKED";

  view.innerHTML = `
    <a class="back-link" href="#/tasks">${icon("arrowLeft")} 返回任务列表</a>
    <div class="detail-top">
      <div style="min-width:0">
        <div class="detail-title-row">
          <h1 class="detail-title">${esc(task.id)}</h1>
          ${statusBadge(task.status)}
          ${approval.pending ? '<span class="chip accent">待审批</span>' : ""}
          ${running ? '<span class="chip accent">自动推进中</span>' : ""}
        </div>
        <p class="detail-request">${esc(task.request || "（无需求描述）")}</p>
        <div class="inline-row" style="margin-top:8px">
          <span class="chip">计划 v${task.plan_version || 0}</span>
          <span class="chip">最大重试 ${root.max_retries ?? 3}</span>
          <span class="chip">更新于 ${esc(timeAgo(task.updated_at))}</span>
          <span class="chip" id="last-refresh">最近刷新 ${esc(state.taskDetailLastRefresh ? fmtTime(state.taskDetailLastRefresh) : "—")}</span>
          ${detail.workspaceRoot ? `<span class="chip mono" title="${esc(detail.workspaceRoot)}">${esc(detail.workspaceRoot)}</span>` : ""}
        </div>
      </div>
      <div class="detail-actions">
        <button class="btn ghost" data-action="refresh">${icon("refresh")} 刷新</button>
        ${
          running && detail.canStop === false
            ? '<span class="chip">其他进程正在运行</span>'
            : running
            ? `<button class="btn danger" data-action="stop-task" data-task="${esc(task.id)}">${icon("stop")} 停止自动推进</button>`
            : `<button class="btn primary" data-action="run-task" data-task="${esc(task.id)}" ${runDisabled ? "disabled" : ""} title="${runDisabled ? "当前状态不可自动推进（WAITING_APPROVAL / BLOCKED / DONE 需先处理）" : ""}">${icon("play")} ${esc(runLabel)}</button>`
        }
      </div>
    </div>
    ${approvalHtml}${pendingResumeHtml}${errorHtml}${warningHtml}
    <div class="detail-metrics">
      <div class="metric-card">
        <div class="metric-label">步骤进度</div>
        <div class="metric-value">${passCount} / ${total}</div>
        <div class="metric-sub">PASS / SKIPPED 步骤数</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">尝试与重试</div>
        <div class="metric-value">${retries} <span style="font-size:13px;color:var(--muted);font-weight:600">/ ${maxRetries}</span></div>
        <div class="metric-sub">已用重试 / 总预算</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">就绪队列</div>
        <div class="metric-value">${(detail.ready || []).length}</div>
        <div class="metric-sub">${(detail.ready || []).map((s) => s.id).join(", ") || "暂无 ready 步骤"}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">自动推进</div>
        <div class="metric-value" style="font-size:15px">${running ? "运行中" : task.status === "WAITING_APPROVAL" ? "等待审批" : task.status === "BLOCKED" ? "已停止" : task.status === "DONE" ? "已完成" : "空闲"}</div>
        <div class="metric-sub">${running ? "正在等待员工线程回传" : "可点击开始继续"}</div>
      </div>
    </div>

    <div class="panel dag-panel">
      <div class="panel-head">
        <div>
          <div class="panel-title">${icon("branch")} 步骤依赖图（DAG）</div>
          <div class="panel-sub">依赖关系由编排器在计划中定义；只有依赖全部 PASS/SKIPPED 的步骤才会进入 ready</div>
        </div>
        <div class="inline-row"><span class="chip">${steps.length} 个步骤</span><span class="chip">${Object.keys(stateObj.plan_employees || {}).length} 个员工</span></div>
      </div>
      <div class="dag-legend">
        <span class="legend-item"><span class="legend-dot" style="background:var(--faint)"></span>等待中</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--blue)"></span>执行中</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--green)"></span>已通过</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--red)"></span>已阻塞</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--purple)"></span>已跳过</span>
      </div>
      <div class="panel-body" style="padding-top:0">${buildDagHtml(steps, { interactive: true })}</div>
    </div>

    <div class="section-head">
      <h2 class="section-title">步骤详情 <span class="count">${steps.length}</span></h2>
      <span class="muted" style="font-size:12px">点击 DAG 节点可定位到对应步骤</span>
    </div>
    <div class="step-list">${stepCards || '<div class="empty-state">该任务没有步骤</div>'}</div>

    <div class="bottom-grid">
      <div class="panel">
        <div class="panel-head">
          <div>
            <div class="panel-title">${icon("clock")} 执行历史</div>
            <div class="panel-sub">每次 PASS / FAIL / BLOCKED / RESET / SKIP 的结构化记录</div>
          </div>
          <span class="chip">${history.length} 条</span>
        </div>
        <div class="panel-body">${historyHtml}</div>
      </div>
      <div class="panel">
        <div class="panel-head">
          <div>
            <div class="panel-title">${icon("terminal")} 自动化日志</div>
            <div class="panel-sub">控制台调度、线程复用与回传解析的实时事件</div>
          </div>
          <span class="chip">${events.length} 条</span>
        </div>
        <div class="panel-body">
          ${eventsHtml}
          <div class="callout" style="margin-top:12px">
            控制台以编排器身份推进状态：通过纯 Node 引擎（<code>lib/dag-state.mjs</code>）计算 ready/start/finish，并通过 T3 通道（默认官方 <code>t3</code> CLI，或 MCP 工具 <code>t3_thread_launch</code> / <code>t3_thread_send</code> / <code>t3_thread_wait</code> / <code>t3_thread_read</code>）与员工线程交互。
          </div>
        </div>
      </div>
    </div>`;

  fillIcons(view);
  const log = $("#event-log");
  if (log) log.scrollTop = log.scrollHeight;
  const note = $("[data-approval-note]", view);
  if (note && !note.dataset.bound) {
    note.dataset.bound = "1";
    note.addEventListener("input", () => {
      state.noteDrafts[note.dataset.approvalNote] = note.value;
    });
  }
  drawAllDags();
  requestAnimationFrame(() => drawAllDags());
}

function buildDagHtml(steps, { interactive = false } = {}) {
  if (!steps || !steps.length) {
    return `<div class="empty-state"><div class="empty-sub" style="margin:0">暂无步骤，添加步骤后将在这里预览依赖图</div></div>`;
  }
  const byId = new Map(steps.map((s, i) => [s.id, { ...s, _idx: i }]));
  const levelCache = new Map();
  function levelOf(id, stack = new Set()) {
    if (levelCache.has(id)) return levelCache.get(id);
    if (stack.has(id)) return 0;
    stack.add(id);
    const step = byId.get(id);
    const deps = (step?.depends_on || []).filter((d) => byId.has(d));
    const lvl = deps.length ? Math.max(...deps.map((d) => levelOf(d, stack) + 1)) : 0;
    stack.delete(id);
    levelCache.set(id, lvl);
    return lvl;
  }
  const maxLevel = Math.max(0, ...steps.map((s) => levelOf(s.id)));
  const columns = Array.from({ length: maxLevel + 1 }, () => []);
  for (const step of steps) columns[levelOf(step.id)].push(step);
  const nodeClass = (status) => `node-${slugStatus(status)}`;
  const colsHtml = columns
    .map(
      (col) => `<div class="dag-col">${col
        .map((step) => {
          const status = step.status || "PENDING";
          const attempt = step.attempt || 0;
          const retries = step.retry_count || 0;
          const maxRetries = step.max_retries ?? "";
          return `<div class="dag-node ${nodeClass(status)}" data-step-id="${esc(step.id)}" data-dag-action="${interactive ? "locate-step" : ""}" title="${esc(step.title || step.id)}">
            <div class="dag-node-top">
              <span class="dag-node-id">${esc(step.id)}</span>
              <span class="badge no-dot status-${slugStatus(status)}" style="padding:1px 6px;font-size:10px">${esc((STEP_STATUS_LABEL[status] || status).replace("已", ""))}</span>
            </div>
            <div class="dag-node-title">${esc(step.title || step.id)}</div>
            <div class="dag-node-meta">
              <span>${esc(step.employee || "—")}</span>
              <span>${attempt ? `尝试 ${attempt}` : "未开始"}${retries ? ` · 重试 ${retries}/${maxRetries}` : ""}</span>
            </div>
          </div>`;
        })
        .join("")}</div>`,
    )
    .join("");
  return `<div class="dag-wrap"><div class="dag-canvas" data-dag-canvas>
    <svg class="dag-edges" aria-hidden="true"></svg>
    <div class="dag-columns">${colsHtml}</div>
  </div></div>`;
}

function drawAllDags() {
  for (const canvas of $$("[data-dag-canvas]")) drawDagEdges(canvas);
}

function drawDagEdges(canvas) {
  const svg = $(".dag-edges", canvas);
  if (!svg) return;
  const nodes = $$(".dag-node", canvas);
  if (!nodes.length) {
    svg.innerHTML = "";
    return;
  }
  const canvasRect = canvas.getBoundingClientRect();
  const rects = new Map();
  for (const node of nodes) {
    const r = node.getBoundingClientRect();
    rects.set(node.dataset.stepId, {
      left: r.left - canvasRect.left,
      right: r.right - canvasRect.left,
      top: r.top - canvasRect.top,
      bottom: r.bottom - canvasRect.top,
      cy: r.top - canvasRect.top + r.height / 2,
    });
  }
  const width = canvas.scrollWidth || canvasRect.width;
  const height = canvas.scrollHeight || canvasRect.height;
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  const defs = `<defs><marker id="dag-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="rgba(148,163,184,.65)"/></marker></defs>`;
  const paths = [];
  const cardById = new Map();
  for (const node of nodes) {
    const stepId = node.dataset.stepId;
    const card = node.closest(".step-card");
    if (card) cardById.set(stepId, card);
  }
  void cardById;
  for (const node of nodes) {
    const stepId = node.dataset.stepId;
    const target = rects.get(stepId);
    if (!target) continue;
    // find dependencies from the rendered node's sibling info is not stored; use canvas dataset? Build from state.
    const steps = getStepsForCanvas(canvas);
    const step = steps.find((s) => s.id === stepId);
    if (!step) continue;
    for (const dep of step.depends_on || []) {
      const source = rects.get(dep);
      if (!source) continue;
      const x1 = source.right;
      const y1 = source.cy;
      const x2 = target.left - 2;
      const y2 = target.cy;
      const dx = Math.max(28, (x2 - x1) * 0.5);
      paths.push(`<path d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" fill="none" stroke="rgba(148,163,184,.42)" stroke-width="1.6" marker-end="url(#dag-arrow)"/>`);
    }
  }
  svg.innerHTML = defs + paths.join("");
}

function getStepsForCanvas(canvas) {
  // Task detail canvas is inside #view; new task preview inside #new-dag-preview.
  if (canvas.closest("#new-dag-preview")) {
    return (state.planDraft?.steps || []).map((s) => ({ id: s.id, depends_on: s.depends_on || [] }));
  }
  return (state.taskDetail?.state?.steps || []).map((s) => ({ id: s.id, depends_on: s.depends_on || [] }));
}

/* ---------- New task builder ---------- */
function renderNewTaskPage() {
  const draft = state.planDraft || blankDraft();
  const meta = state.newTaskMeta;
  const templates = state.templates || [];
  const tplChips = [
    ...templates.map((tpl) => ({
      id: tpl.id,
      label: tpl.name,
      desc: tpl.description || "",
    })),
    { id: "blank", label: "空白计划", desc: "从零开始定义员工与步骤" },
  ];
  const activeTpl = draft.templateId || "blank";

  const employeeRows = draft.employees
    .map(
      (emp, idx) => `
      <div class="employee-edit-row">
        <div class="field">
          <label>employee_id</label>
          <input class="input input-sm mono" value="${esc(emp.id)}" data-emp-index="${idx}" data-emp-field="id" placeholder="如 analyst" />
        </div>
        <div class="field">
          <label>显示名</label>
          <input class="input input-sm" value="${esc(emp.name)}" data-emp-index="${idx}" data-emp-field="name" placeholder="需求分析师" />
        </div>
        <div class="field">
          <label>角色规范 role_file</label>
          <input class="input input-sm mono" value="${esc(emp.role_file)}" data-emp-index="${idx}" data-emp-field="role_file" placeholder=".agents/roles/analyst.md" />
        </div>
        <button class="btn sm danger" type="button" data-action="remove-employee" data-index="${idx}" title="移除员工" ${draft.employees.length <= 1 ? "disabled" : ""}>${icon("x")}</button>
      </div>`,
    )
    .join("");

  const employeeOptions = (selected) =>
    draft.employees
      .map((emp) => `<option value="${esc(emp.id)}" ${emp.id === selected ? "selected" : ""}>${esc(emp.id)}${emp.name && emp.name !== emp.id ? ` · ${esc(emp.name)}` : ""}</option>`)
      .join("");

      const stepEditors = draft.steps
    .map((step, idx) => {
      const depChips = draft.steps
        .filter((other) => other.id !== step.id)
        .map(
          (other) => `<label class="check-chip"><input type="checkbox" data-step-index="${idx}" data-step-deps="1" value="${esc(other.id)}" ${step.depends_on.includes(other.id) ? "checked" : ""}/>${esc(other.id)}</label>`,
        )
        .join("");
      const policyOptions = [
        ["", "auto（默认）"],
        ["resume", "resume（复用上下文）"],
        ["fresh", "fresh（新上下文 + 经验）"],
        ["checkpoint", "checkpoint（压缩检查点）"],
      ]
        .map(
          ([value, label]) =>
            `<option value="${value}" ${(step.context_policy || "") === value ? "selected" : ""}>${label}</option>`,
        )
        .join("");
      return `
      <div class="step-edit-card">
        <div class="step-edit-head">
          <div class="step-edit-title"><span class="step-index">${idx + 1}</span> 步骤定义</div>
          <button class="btn sm ghost" type="button" data-action="remove-step" data-index="${idx}" ${draft.steps.length <= 1 ? "disabled" : ""}>${icon("x")} 移除步骤</button>
        </div>
        <div class="form-grid three">
          <div class="field">
            <label>step id</label>
            <input class="input input-sm mono" value="${esc(step.id)}" data-step-index="${idx}" data-step-field="id" placeholder="如 analysis" />
          </div>
          <div class="field">
            <label>标题</label>
            <input class="input input-sm" value="${esc(step.title)}" data-step-index="${idx}" data-step-field="title" placeholder="步骤标题" />
          </div>
          <div class="field">
            <label>执行员工</label>
            <select class="input input-sm" data-step-index="${idx}" data-step-field="employee">${employeeOptions(step.employee)}</select>
          </div>
        </div>
        <div class="form-grid" style="margin-top:10px">
          <div class="field">
            <label>依赖步骤 depends_on（可多选）</label>
            <div class="dep-checks">${depChips || '<span class="faint">暂无其他步骤</span>'}</div>
          </div>
          <div class="field">
            <label>最大重试次数 max_retries</label>
            <input class="input input-sm" type="number" min="0" step="1" value="${esc(step.max_retries ?? "")}" placeholder="留空继承任务默认" data-step-index="${idx}" data-step-field="max_retries" />
          </div>
          <div class="field">
            <label>上下文策略 context_policy</label>
            <select class="input input-sm" data-step-index="${idx}" data-step-field="context_policy">${policyOptions}</select>
          </div>
        </div>
        <div class="form-grid" style="margin-top:10px">
          <div class="field">
            <label>步骤角色文件（可选）</label>
            <input class="input input-sm mono" data-step-index="${idx}" data-step-field="role_file" value="${esc(step.role_file || "")}" placeholder="沿用员工角色" />
          </div>
          <div class="field">
            <label>输出校验</label>
            <select class="input input-sm" data-step-index="${idx}" data-step-field="output_policy">
              <option value="compat">兼容 · 检查文件是否存在</option>
              <option value="strict" ${step.output_policy === "strict" ? "selected" : ""}>严格 · 检查非空和本次更新</option>
            </select>
          </div>
        </div>
        <div class="field" style="margin-top:10px">
          <label>步骤指令 instructions</label>
          <textarea class="input input-sm" rows="2" data-step-index="${idx}" data-step-field="instructions" placeholder="给员工的自包含任务说明">${esc(step.instructions)}</textarea>
        </div>
        <div class="form-grid" style="margin-top:10px">
          <div class="field">
            <label>输入 / 上游产物 inputs（每行一条）</label>
            <textarea class="input input-sm mono" rows="2" data-step-index="${idx}" data-step-field="inputs" placeholder=".agent-flow/<task_id>/handoffs/previous.md">${esc((step.inputs || []).join("\n"))}</textarea>
          </div>
          <div class="field">
            <label>期望输出 outputs（每行一条）</label>
            <textarea class="input input-sm mono" rows="2" data-step-index="${idx}" data-step-field="outputs" placeholder=".agent-flow/<task_id>/handoffs/step.md">${esc((step.outputs || []).join("\n"))}</textarea>
          </div>
        </div>
        <div class="field" style="margin-top:10px">
          <label>验收标准 acceptance（每行一条）</label>
          <textarea class="input input-sm" rows="2" data-step-index="${idx}" data-step-field="acceptance" placeholder="可量化验收标准">${esc((step.acceptance || []).join("\n"))}</textarea>
        </div>
      </div>`;
    })
    .join("");

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">新建任务</h1>
        <p class="page-sub">定义员工与步骤依赖（DAG）。员工数量不限，依赖由你决定；也可以选一个模板快速开始。</p>
      </div>
    </div>

    <div class="builder-grid">
      <div class="form-stack">
        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 12px">
            <div>
              <div class="panel-title">${icon("file")} 任务信息</div>
              <div class="panel-sub">需求会写入 STATE.json，并作为每个步骤 Prompt 的背景</div>
            </div>
          </div>
          <div class="form-grid">
            <div class="field">
              <label>任务 ID（可留空自动生成）</label>
              <input class="input mono" id="new-task-id" value="${esc(meta.taskId)}" placeholder="例如 20261221-fix-login" />
            </div>
            <div class="field">
              <label>任务级最大重试次数（默认每步继承）</label>
              <input class="input" id="new-max-retries" type="number" min="0" step="1" value="${esc(meta.maxRetries)}" />
            </div>
            <div class="field full">
              <label>需求描述</label>
              <textarea class="input" id="new-request" rows="3" placeholder="用 1-3 句话描述要实现/修复什么、当前问题与目标">${esc(meta.request)}</textarea>
            </div>
          </div>
          <div class="inline-row" style="margin-top:12px">
            <label class="check-chip" style="font-family:var(--sans);padding:6px 10px"><input type="checkbox" id="new-auto-run" ${meta.autoRun ? "checked" : ""}/> 创建后立即自动推进（调用员工线程）</label>
          </div>
        </div>

        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 12px">
            <div>
              <div class="panel-title">${icon("rocket")} 选择计划模板</div>
              <div class="panel-sub">模板会覆盖当前员工与步骤定义，需求描述会保留</div>
            </div>
          </div>
          <div class="template-chips">
            ${tplChips
              .map(
                (tpl) =>
                  `<button type="button" class="tpl-chip ${activeTpl === tpl.id ? "active" : ""}" data-action="pick-template" data-template="${esc(tpl.id)}" title="${esc(tpl.desc)}">${esc(tpl.label)}</button>`,
              )
              .join("")}
          </div>
          <div class="role-tip" style="margin-top:12px;margin-bottom:0">
            <span>需要示例角色规范？把内置的 analyst / backend-dev / frontend-dev / reviewer / designer / implementer / tester 复制到工作区 <code>.agents/roles/</code>，并初始化模板与注册表。</span>
            <button class="btn sm ghost" type="button" data-action="bootstrap-workspace">${icon("file")} 初始化示例角色与模板</button>
          </div>
        </div>

        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 12px">
            <div>
              <div class="panel-title">${icon("users")} 员工（<span id="emp-count">${draft.employees.length}</span> 个）</div>
              <div class="panel-sub">每个 employee_id 对应一条可长期复用的 T3 Code 线程；首次使用自动登记到 .agent-flow/employees.json</div>
            </div>
            <button class="btn sm ghost" type="button" data-action="add-employee">${icon("plus")} 添加员工</button>
          </div>
          <div id="employee-list">${employeeRows}</div>
        </div>

        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 12px">
            <div>
              <div class="panel-title">${icon("branch")} 步骤与依赖（<span id="step-count">${draft.steps.length}</span> 个）</div>
              <div class="panel-sub">depends_on 决定依赖关系；只有所有依赖 PASS/SKIPPED 后步骤才会 ready</div>
            </div>
            <button class="btn sm ghost" type="button" data-action="add-step">${icon("plus")} 添加步骤</button>
          </div>
          <div id="step-list-editor">${stepEditors}</div>
        </div>
      </div>

      <div class="preview-panel">
        <div class="panel preview-card">
          <div class="panel-title" style="margin-bottom:10px">${icon("branch")} 实时预览</div>
          <div class="preview-stats">
            <span class="chip" id="preview-emp-stat">${draft.employees.length} 员工</span>
            <span class="chip" id="preview-step-stat">${draft.steps.length} 步骤</span>
            <span class="chip" id="preview-tpl-stat">${esc(activeTpl)}</span>
          </div>
          <div id="new-dag-preview">${buildDagHtml(draft.steps)}</div>
          <div id="new-validation"></div>
          <div id="plan-injection-preview" style="margin-top:10px"></div>
          <div class="preview-actions">
            <button class="btn primary" type="button" id="create-task-btn" data-action="create-task">${icon("rocket")} 创建任务</button>
            <a class="btn ghost" href="#/dashboard">取消</a>
          </div>
        </div>
        <div class="callout">
          <strong>创建后会发生什么？</strong><br/>
          控制台会写入 <code>.agent-flow/&lt;task_id&gt;/plan.json</code> 与 <code>STATE.json</code>，按 <code>ready → start → 委派员工线程 → 校验回传 → finish</code> 自动推进。首次使用的员工会通过 <code>t3_thread_launch</code> 创建真实线程；后续任务与步骤复用同一线程。
        </div>
      </div>
    </div>`;
}

function validateDraft(draft) {
  const errors = [];
  const idRe = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
  if (!draft.employees.length) errors.push("至少需要 1 个员工");
  if (!draft.steps.length) errors.push("至少需要 1 个步骤");
  const empIds = new Set();
  for (const emp of draft.employees) {
    if (!idRe.test(emp.id || "")) errors.push(`员工 ID 非法：${emp.id || "(空)"}`);
    if (empIds.has(emp.id)) errors.push(`员工 ID 重复：${emp.id}`);
    empIds.add(emp.id);
    if (!emp.role_file || !emp.role_file.trim()) errors.push(`员工 ${emp.id || "(空)"} 缺少 role_file`);
  }
  const stepIds = new Set();
  for (const step of draft.steps) {
    if (!idRe.test(step.id || "")) errors.push(`步骤 ID 非法：${step.id || "(空)"}`);
    if (stepIds.has(step.id)) errors.push(`步骤 ID 重复：${step.id}`);
    stepIds.add(step.id);
    if (!empIds.has(step.employee)) errors.push(`步骤 ${step.id || "(空)"} 引用了不存在的员工：${step.employee || "(空)"}`);
    if (
      step.max_retries !== undefined &&
      step.max_retries !== null &&
      step.max_retries !== ""
    ) {
      if (!Number.isInteger(Number(step.max_retries)) || Number(step.max_retries) < 0) {
        errors.push(`步骤 ${step.id || "(空)"} 的 max_retries 必须是非负整数，或留空继承任务默认`);
      }
    }
    if (step.context_policy && !["auto", "resume", "fresh", "checkpoint"].includes(step.context_policy)) {
      errors.push(`步骤 ${step.id || "(空)"} 的 context_policy 非法：${step.context_policy}`);
    }
  }
  for (const step of draft.steps) {
    for (const dep of step.depends_on || []) {
      if (dep === step.id) errors.push(`步骤 ${step.id} 不能依赖自身`);
      else if (!stepIds.has(dep)) errors.push(`步骤 ${step.id} 依赖不存在的步骤：${dep}`);
    }
  }
  // cycle detection
  const byId = new Map(draft.steps.map((s) => [s.id, s]));
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) {
      errors.push(`步骤依赖存在环：${id}`);
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id)?.depends_on || []) {
      if (byId.has(dep)) visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const step of draft.steps) visit(step.id);
  return [...new Set(errors)];
}

function draftToPlan(draft) {
  const employees = {};
  for (const emp of draft.employees) {
    const id = (emp.id || "").trim();
    if (!id) continue;
    employees[id] = {
      name: (emp.name || id).trim(),
      role_file: (emp.role_file || `.agents/roles/${id}.md`).trim(),
    };
  }
  const steps = draft.steps.map((step) => {
    const out = {
      id: (step.id || "").trim(),
      title: (step.title || step.id || "").trim(),
      employee: step.employee,
      depends_on: [...(step.depends_on || [])],
      instructions: step.instructions || "",
      inputs: splitLines(step.inputs),
      outputs: splitLines(step.outputs),
      acceptance: splitLines(step.acceptance),
    };
    if (
      step.max_retries !== undefined &&
      step.max_retries !== null &&
      step.max_retries !== "" &&
      Number.isFinite(Number(step.max_retries))
    ) {
      out.max_retries = Number(step.max_retries);
    }
    if (step.context_policy) out.context_policy = step.context_policy;
    if (step.role_file) out.role_file = step.role_file;
    if (step.output_policy) out.output_policy = step.output_policy;
    return out;
  });
  return { description: "由 T3 Agent Console 创建", employees, steps };
}

function updateNewTaskPreview() {
  const draft = state.planDraft;
  if (!draft) return;
  const errors = validateDraft(draft);
  const empStat = $("#preview-emp-stat");
  const stepStat = $("#preview-step-stat");
  if (empStat) empStat.textContent = `${draft.employees.length} 员工`;
  if (stepStat) stepStat.textContent = `${draft.steps.length} 步骤`;
  const empCount = $("#emp-count");
  const stepCount = $("#step-count");
  if (empCount) empCount.textContent = String(draft.employees.length);
  if (stepCount) stepCount.textContent = String(draft.steps.length);
  const dagPreview = $("#new-dag-preview");
  if (dagPreview) {
    dagPreview.innerHTML = buildDagHtml(draft.steps);
    drawAllDags();
    requestAnimationFrame(() => drawAllDags());
  }
  const validation = $("#new-validation");
  if (validation) {
    validation.innerHTML = errors.length
      ? `<div class="validation-list">${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</div>`
      : `<div class="validation-list ok">✓ 计划结构有效，可以创建任务</div>`;
  }
  const btn = $("#create-task-btn");
  if (btn) btn.disabled = errors.length > 0;
  schedulePlanPreview();
}

function schedulePlanPreview() {
  if (state.planPreviewTimer) clearTimeout(state.planPreviewTimer);
  if (state.route.name !== "new") return;
  state.planPreviewTimer = setTimeout(async () => {
    if (state.route.name !== "new") return;
    try {
      const plan = draftToPlan(state.planDraft || blankDraft());
      const preview = await api("/api/plan/preview", {
        method: "POST",
        body: { request: state.newTaskMeta.request || "", plan },
      });
      if (state.route.name !== "new") return;
      state.planPreview = preview;
      state.planPreviewError = null;
    } catch (error) {
      if (state.route.name !== "new") return;
      state.planPreview = null;
      state.planPreviewError = error.message;
    }
    renderPlanPreview();
  }, 250);
}

function renderPlanPreview() {
  const el = $("#plan-injection-preview");
  if (!el || state.route.name !== "new") return;
  if (state.planPreviewError) {
    el.innerHTML = `<div class="callout">注入预估失败：${esc(state.planPreviewError)}</div>`;
    return;
  }
  const preview = state.planPreview;
  if (!preview) {
    el.innerHTML = `<div class="panel-sub">计算知识来源与预计注入字符…</div>`;
    return;
  }
  const rows = (preview.steps || [])
    .map((step) => {
      const sources = (step.knowledge_entries || []).map((e) => `<code>${esc(e.id.slice(0, 40))}</code>`).join("、") || "无";
      return `<div style="margin-top:6px;font-size:12px;line-height:1.55">
        <strong>${esc(step.id)}</strong>（${esc(step.employee)}）${step.role_exists ? "" : ' <span style="color:var(--red)">角色文件不存在</span>'}
        <br/>知识来源：${sources}
        <br/>预计字符：prompt≈${step.estimated_prompt_chars}（知识 ${step.knowledge_chars} + 经验 ${step.employee_memory_chars}）
      </div>`;
    })
    .join("");
  el.innerHTML = `<div class="panel-sub" style="font-weight:600;color:var(--text)">预计注入（只读预估，不创建任务）</div>${rows}`;
}

function bindNewTaskEvents() {
  const view = $("#view");
  const metaTaskId = $("#new-task-id");
  const metaRequest = $("#new-request");
  const metaRetries = $("#new-max-retries");
  const metaAuto = $("#new-auto-run");
  metaTaskId?.addEventListener("input", () => {
    state.newTaskMeta.taskId = metaTaskId.value;
  });
  metaRequest?.addEventListener("input", () => {
    state.newTaskMeta.request = metaRequest.value;
  });
  metaRetries?.addEventListener("input", () => {
    state.newTaskMeta.maxRetries = Number(metaRetries.value);
  });
  metaAuto?.addEventListener("change", () => {
    state.newTaskMeta.autoRun = metaAuto.checked;
  });

  // remember old ids before renaming so dependencies can be updated
  view.onfocusin = (e) => {
    const t = e.target;
    if (t.matches("[data-emp-field='id']")) t.dataset.oldValue = t.value;
    if (t.matches("[data-step-field='id']")) t.dataset.oldValue = t.value;
  };
  view.oninput = (e) => {
    const t = e.target;
    const draft = state.planDraft;
    if (!draft) return;
    if (t.matches("[data-emp-index]")) {
      const idx = Number(t.dataset.empIndex);
      const field = t.dataset.empField;
      if (draft.employees[idx]) {
        draft.employees[idx][field] = t.value;
        if (field === "id") {
          // live-update step employee selects? re-render on change instead
        }
      }
    } else if (t.matches("[data-step-index][data-step-field]")) {
      const idx = Number(t.dataset.stepIndex);
      const field = t.dataset.stepField;
      const step = draft.steps[idx];
      if (!step) return;
      if (field === "inputs" || field === "outputs" || field === "acceptance") {
        step[field] = splitLines(t.value);
      } else if (field === "max_retries") {
        step.max_retries = t.value === "" ? undefined : Number(t.value);
      } else {
        step[field] = t.value;
      }
    }
    updateNewTaskPreview();
  };
  view.onchange = (e) => {
    const t = e.target;
    const draft = state.planDraft;
    if (!draft) return;
    if (t.matches("[data-emp-field='id']")) {
      const idx = Number(t.dataset.empIndex);
      const oldId = t.dataset.oldValue || "";
      const newId = t.value.trim();
      if (oldId && oldId !== newId && newId) {
        for (const step of draft.steps) {
          if (step.employee === oldId) step.employee = newId;
        }
      }
      renderNewTaskPage();
      bindNewTaskEvents();
      updateNewTaskPreview();
      fillIcons($("#view"));
      return;
    }
    if (t.matches("[data-step-field='context_policy']")) {
      const idx = Number(t.dataset.stepIndex);
      if (draft.steps[idx]) draft.steps[idx].context_policy = t.value;
      updateNewTaskPreview();
      return;
    }
    if (t.matches("[data-step-field='employee']")) {
      const idx = Number(t.dataset.stepIndex);
      if (draft.steps[idx]) draft.steps[idx].employee = t.value;
      updateNewTaskPreview();
      return;
    }
    if (t.matches("[data-step-field='id']")) {
      const idx = Number(t.dataset.stepIndex);
      const oldId = t.dataset.oldValue || "";
      const newId = t.value.trim();
      if (oldId && oldId !== newId && newId) {
        for (const step of draft.steps) {
          step.depends_on = (step.depends_on || []).map((d) => (d === oldId ? newId : d));
        }
      }
      renderNewTaskPage();
      bindNewTaskEvents();
      updateNewTaskPreview();
      fillIcons($("#view"));
      return;
    }
    if (t.matches("[data-step-deps]")) {
      const idx = Number(t.dataset.stepIndex);
      const step = draft.steps[idx];
      if (!step) return;
      const depId = t.value;
      if (t.checked) {
        if (!step.depends_on.includes(depId)) step.depends_on.push(depId);
      } else {
        step.depends_on = step.depends_on.filter((d) => d !== depId);
      }
      updateNewTaskPreview();
    }
  };
}

function applyTemplate(templateId) {
  const draft = state.planDraft || blankDraft();
  if (templateId === "blank") {
    const next = blankDraft();
    state.planDraft = next;
    state.newTaskTemplateId = "blank";
  } else {
    const tpl = state.templates.find((t) => t.id === templateId);
    if (!tpl) return;
    state.planDraft = templateToDraft(tpl);
    state.newTaskTemplateId = tpl.id;
  }
  renderNewTaskPage();
  bindNewTaskEvents();
  updateNewTaskPreview();
  fillIcons($("#view"));
  void draft;
}

async function handleCreateTask(button) {
  const draft = state.planDraft;
  if (!draft) return;
  const errors = validateDraft(draft);
  if (errors.length) {
    toast(`计划校验失败：${errors[0]}`, "error");
    return;
  }
  const meta = state.newTaskMeta;
  if (!meta.request.trim()) {
    toast("请填写需求描述", "error");
    const req = $("#new-request");
    req?.focus();
    return;
  }
  const maxRetries = Number(meta.maxRetries);
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    toast("任务级最大重试次数必须是非负整数", "error");
    return;
  }
  const taskId = meta.taskId.trim();
  if (taskId && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(taskId)) {
    toast("任务 ID 只能包含字母、数字、点、下划线和连字符", "error");
    return;
  }
  if (button) button.disabled = true;
  try {
    const res = await api("/api/tasks", {
      method: "POST",
      body: {
        taskId: taskId || undefined,
        request: meta.request.trim(),
        maxRetries,
        plan: draftToPlan(draft),
        autoRun: meta.autoRun,
      },
    });
    const id = res.task?.id || taskId;
    toast(`任务已创建${res.autoRunStarted ? "，自动推进已开始" : ""}`, "success");
    if (res.warning) toast(res.warning, "warn", 5000);
    state.planDraft = null;
    state.newTaskTemplateId = null;
    state.newTaskMeta = { taskId: "", request: "", maxRetries: 3, autoRun: true };
    location.hash = `#/task/${encodeURIComponent(id)}`;
  } catch (error) {
    toast(`创建失败：${error.message}`, "error", 5000);
    if (button) button.disabled = false;
  }
}

/* ---------- Settings ---------- */
function renderSettingsPage() {
  const cfg = state.config;
  if (!cfg) return `<div class="skeleton"></div>`;
  const isMock = cfg.mode === "mock";
  const result = state.settingsResult;
  const resultHtml = result
    ? `<div class="result-box ${result.ok ? "ok" : "err"}">
        ${
          result.ok
            ? `<dl class="kv-list">
                <dt>状态</dt><dd>✓ 已连接 T3 Code${result.mode === "mock" ? "（演示模式）" : ""}</dd>
                <dt>环境 ID</dt><dd class="mono">${esc(result.environmentId || "—")}</dd>
                <dt>当前线程</dt><dd class="mono">${esc(result.currentThreadId || "—")}</dd>
                <dt>项目 ID</dt><dd class="mono">${esc(result.projectId || "—")}</dd>
                <dt>服务版本</dt><dd>${esc(result.serverVersion || "—")}</dd>
                <dt>机器标签</dt><dd>${esc(result.label || "—")}</dd>
              </dl>`
            : `<div style="color:#fda4af">${esc(result.error || "连接失败")}</div>`
        }
      </div>`
    : "";
  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">连接设置</h1>
        <p class="page-sub">配置工作区目录、执行模式与 T3 Code MCP 连接。控制台通过 T3 Code 线程工具操作真实的员工线程。</p>
      </div>
    </div>
    <div class="settings-grid">
      <div class="form-stack">
        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 12px">
            <div>
              <div class="panel-title">${icon("file")} 工作区</div>
              <div class="panel-sub">控制台会在该目录下读写 .agent-flow/ 与 .agents/roles/；支持任意项目目录</div>
            </div>
          </div>
          <div class="field">
            <label>工作区根目录（绝对路径）</label>
            <input class="input mono" id="cfg-workspace" value="${esc(cfg.workspaceRoot)}" placeholder="/path/to/your/project" />
            <div class="hint">纯 Node 引擎 <code>lib/dag-state.mjs</code> 会直接读写该目录下的任务文件 <code>.agent-flow/&lt;task_id&gt;/</code>。</div>
          </div>
          <div class="inline-row" style="margin-top:12px">
            <button class="btn ghost" type="button" data-action="bootstrap-workspace">${icon("file")} 初始化示例角色、模板与注册表</button>
            ${state.bootstrapNotice ? `<span class="chip">${esc(state.bootstrapNotice)}</span>` : ""}
          </div>
        </div>

        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 12px">
            <div>
              <div class="panel-title">${icon("branch")} 执行模式</div>
              <div class="panel-sub">真实模式通过 T3 Code MCP 调用 t3_thread_launch / t3_thread_send / t3_thread_wait / t3_thread_read</div>
            </div>
          </div>
          <div class="mode-cards">
            <label class="mode-card ${!isMock ? "active" : ""}">
              <input type="radio" name="cfg-mode" value="t3" ${!isMock ? "checked" : ""}/>
              <div>
                <div class="mode-title">T3 Code 真实线程（推荐）</div>
                <div class="mode-desc">创建并复用真实 T3 Code 员工线程；需要已配置 MCP Endpoint 与 Token（从 T3 Code 环境启动时自动读取）。</div>
              </div>
            </label>
            <label class="mode-card ${isMock ? "active" : ""}">
              <input type="radio" name="cfg-mode" value="mock" ${isMock ? "checked" : ""}/>
              <div>
                <div class="mode-title">本地演示模拟</div>
                <div class="mode-desc">不调用真实 T3 线程，内置模拟员工会立即返回 PASS 并生成占位产物，适合体验 UI 或离线演示。</div>
              </div>
            </label>
          </div>
        </div>

        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 12px">
            <div>
              <div class="panel-title">${icon("terminal")} T3 Code MCP 连接</div>
              <div class="panel-sub">未填写时自动读取环境变量 <code>T3_ACP_MCP_ENDPOINT</code> / <code>T3_ACP_MCP_AUTHORIZATION</code>（或 <code>T3_MCP_TOKEN</code>）</div>
            </div>
          </div>
          <div class="form-grid">
            <div class="field full">
              <label>MCP Endpoint</label>
              <input class="input mono" id="cfg-endpoint" value="${esc(cfg.t3.endpoint)}" placeholder="http://127.0.0.1:3773/mcp" />
              <div class="hint">当前来源：${esc(cfg.t3.endpointSource)}；默认 http://127.0.0.1:3773/mcp</div>
            </div>
            <div class="field full">
              <label>MCP Token / Authorization <span class="faint">（${esc(cfg.t3.tokenHint)}，来源：${esc(cfg.t3.tokenSource)}）</span></label>
              <input class="input mono" id="cfg-token" type="password" autocomplete="off" placeholder="${cfg.t3.configured ? "留空保持当前 Token 不变" : "粘贴 T3_ACP_MCP_AUTHORIZATION 或 Token（Bearer ... 可省略 Bearer）"}" />
              <div class="hint">Token 仅保存在本机 <code>.data/config.json</code>（权限 0600）且不会回显；环境变量中的 Token 不会被写入配置文件。</div>
            </div>
          </div>
          <div class="inline-row" style="margin-top:12px">
            <label class="check-chip" style="font-family:var(--sans);padding:6px 10px"><input type="checkbox" id="cfg-clear-token"/> 清除已保存的 Token（回退到环境变量）</label>
          </div>
          <div class="form-grid" style="margin-top:10px">
            <div class="field">
              <label>T3 传输通道</label>
              <select class="input" id="cfg-transport">
                <option value="cli" ${(cfg.t3Transport || "cli") === "cli" ? "selected" : ""}>官方 t3 CLI（独立线程，默认推荐）</option>
                <option value="workflow" ${cfg.t3Transport === "workflow" ? "selected" : ""}>官方 t3 Workflow（agent-console-step）</option>
                <option value="mcp" ${cfg.t3Transport === "mcp" ? "selected" : ""}>MCP（兼容旧父线程上下文）</option>
              </select>
              <div class="hint">CLI/Workflow 不依赖父线程 MCP Token；Workflow 需先安装工作流并在 T3 服务中启用 Workflows。</div>
            </div>
            <div class="field">
              <label>老板线程 ID（可选，用于完成/审批/阻塞通知）</label>
              <input class="input mono" id="cfg-boss-thread" value="${esc(cfg.bossThreadId || "")}" placeholder="仅 CLI/Workflow 通道生效" />
            </div>
            <div class="field">
              <label>T3 数据目录（可选，T3CODE_HOME）</label>
              <input class="input mono" id="cfg-basedir" value="${esc(cfg.t3BaseDir || "")}" placeholder="留空使用默认 ~/.t3" />
            </div>
            <div class="field">
              <label>默认 Provider（可选，CLI/Workflow）</label>
              <input class="input mono" id="cfg-provider" value="${esc(cfg.t3Provider || "")}" placeholder="项目无默认模型时填写" />
            </div>
            <div class="field">
              <label>默认 Model（可选，CLI/Workflow）</label>
              <input class="input mono" id="cfg-model" value="${esc(cfg.t3Model || "")}" placeholder="与 Provider 成对填写" />
            </div>
            <div class="field">
              <label>项目 ID（可选，覆盖自动发现）</label>
              <input class="input mono" id="cfg-project" value="${esc(cfg.projectId || "")}" placeholder="留空则使用 MCP 当前线程的 projectId" />
            </div>
            <div class="field">
              <label>环境 ID（可选，覆盖自动发现）</label>
              <input class="input mono" id="cfg-env" value="${esc(cfg.environmentId || "")}" placeholder="留空则使用 t3_environment_read 返回的 environmentId" />
            </div>
            <div class="field">
              <label>单步等待超时（秒）</label>
              <input class="input" id="cfg-wait-timeout" type="number" min="1" step="1" value="${Math.round((cfg.waitTimeoutMs || 600000) / 1000)}" />
            </div>
          </div>
          <div class="inline-row" style="margin-top:14px">
            <button class="btn primary" type="button" data-action="save-settings">${icon("check")} 保存设置</button>
            <button class="btn ghost" type="button" data-action="test-t3">${icon("terminal")} 测试 T3 连接</button>
          </div>
          ${resultHtml}
        </div>
      </div>

      <div class="form-stack">
        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 12px">
            <div>
              <div class="panel-title">${icon("info")} 当前连接状态</div>
              <div class="panel-sub">侧边栏与总览页会同步显示此状态</div>
            </div>
          </div>
          <dl class="kv-list">
            <dt>执行模式</dt><dd>${cfg.mode === "mock" ? "本地演示模拟 (mock)" : "T3 Code 真实线程 (t3)"}</dd>
            <dt>MCP Endpoint</dt><dd class="mono">${esc(cfg.t3.endpoint)}</dd>
            <dt>Endpoint 来源</dt><dd>${esc(cfg.t3.endpointSource)}</dd>
            <dt>Token</dt><dd>${cfg.t3.configured ? `已配置（${esc(cfg.t3.tokenSource)}）` : "未配置"}</dd>
            <dt>最近测试</dt><dd>${
              state.config.mode === "mock"
                ? "演示模式无需 T3 连接"
                : state.t3Test?.ok
                  ? `✓ ${esc(state.t3Test.label || "T3 Code")} · v${esc(state.t3Test.serverVersion || "")}`
                  : state.t3Error
                    ? `<span style="color:#fda4af">${esc(state.t3Error)}</span>`
                    : "尚未测试"
            }</dd>
            <dt>工作区</dt><dd class="mono">${esc(cfg.workspaceRoot)}</dd>
            <dt>配置目录</dt><dd class="mono">${esc(cfg.dataDir)}</dd>
          </dl>
        </div>
        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 10px">
            <div class="panel-title">${icon("info")} 如何获取 T3 Code MCP Token？</div>
          </div>
          <div class="callout">
            1. 在 T3 Code 中打开一个线程，让该线程启动本控制台（例如在终端运行 <code>node server.mjs</code>），进程会继承 <code>T3_ACP_MCP_ENDPOINT</code> 与 <code>T3_ACP_MCP_AUTHORIZATION</code>，无需手工填写。<br/><br/>
            2. 或在 T3 Code 环境里读取这两个变量，把 Endpoint 与 Authorization 填入上方表单后保存。<br/><br/>
            3. 没有真实 T3 环境时，可将执行模式切换为“本地演示模拟”，先体验完整工作流界面。
          </div>
        </div>
        <div class="panel form-card">
          <div class="panel-head" style="padding:0 0 10px">
            <div class="panel-title">${icon("branch")} 引擎与模板</div>
          </div>
          <dl class="kv-list">
            <dt>工作流引擎</dt><dd class="mono">lib/dag-state.mjs (Node.js 18+)</dd>
            <dt>交接模板</dt><dd class="mono">engine/templates/</dd>
            <dt>示例角色</dt><dd class="mono">assets/roles/ (${(state.roles || []).length} 个)</dd>
            <dt>运行期文件</dt><dd class="mono">.agent-flow/employees.json, .agent-flow/&lt;task_id&gt;/</dd>
            <dt>自动化日志</dt><dd class="mono">.agent-flow/&lt;task_id&gt;/console-events.jsonl</dd>
          </dl>
        </div>
      </div>
    </div>`;
}

function bindSettingsEvents() {
  const view = $("#view");
  for (const radio of $$("input[name='cfg-mode']", view)) {
    radio.addEventListener("change", () => {
      for (const card of $$(".mode-card", view)) card.classList.toggle("active", Boolean(card.querySelector("input")?.checked));
    });
  }
}

async function saveSettings(button) {
  const workspaceRoot = $("#cfg-workspace")?.value.trim();
  const mode = $("input[name='cfg-mode']:checked")?.value || "t3";
  const t3Transport = $("#cfg-transport")?.value || "cli";
  const t3BaseDir = $("#cfg-basedir")?.value.trim();
  const t3Provider = $("#cfg-provider")?.value.trim();
  const t3Model = $("#cfg-model")?.value.trim();
  const bossThreadId = $("#cfg-boss-thread")?.value.trim();
  const t3Endpoint = $("#cfg-endpoint")?.value.trim();
  const t3Token = $("#cfg-token")?.value.trim();
  const clearT3Token = Boolean($("#cfg-clear-token")?.checked);
  const projectId = $("#cfg-project")?.value.trim();
  const environmentId = $("#cfg-env")?.value.trim();
  const waitSeconds = Number($("#cfg-wait-timeout")?.value);
  const body = {
    workspaceRoot,
    mode,
    t3Transport,
    t3BaseDir,
    t3Provider,
    t3Model,
    bossThreadId,
    t3Endpoint,
    projectId,
    environmentId,
    waitTimeoutMs: Number.isFinite(waitSeconds) && waitSeconds >= 1 ? Math.round(waitSeconds * 1000) : undefined,
  };
  if (t3Token) body.t3Token = t3Token;
  if (clearT3Token) body.clearT3Token = true;
  if (button) button.disabled = true;
  try {
    state.config = await api("/api/config", { method: "PUT", body });
    state.settingsResult = null;
    await reloadConfigAndT3();
    if (state.config.mode === "t3" && state.config.t3.configured) {
      state.settingsResult = state.t3Test
        ? { ...state.t3Test, ok: true }
        : { ok: false, error: state.t3Error || "连接测试失败" };
    }
    toast("设置已保存", "success");
    render();
  } catch (error) {
    toast(`保存失败：${error.message}`, "error", 5000);
    if (button) button.disabled = false;
  }
}

async function testT3Connection() {
  state.settingsResult = { ok: false, error: "正在连接 T3 Code MCP…" };
  const existing = $(".result-box");
  if (existing) existing.outerHTML = `<div class="result-box">正在连接 T3 Code MCP…</div>`;
  try {
    const info = await api("/api/t3/test", { method: "POST" });
    state.t3Test = info;
    state.t3Error = null;
    state.settingsResult = { ...info, ok: true };
    toast("T3 Code 连接成功", "success");
  } catch (error) {
    state.t3Error = error.message;
    state.settingsResult = { ok: false, error: error.message };
    toast("T3 Code 连接失败", "error", 4500);
  }
  renderChrome();
  // Re-render result area by full settings re-render (form values preserved from config)
  if (state.route.name === "settings") {
    const view = $("#view");
    const active = document.activeElement;
    void active;
    view.innerHTML = renderSettingsPage();
    fillIcons(view);
    bindSettingsEvents();
  }
}

/* ---------- Actions / modals ---------- */
async function openFileModal(path) {
  showModal(
    `<div class="modal-head"><div class="modal-title">${esc(path)}</div><button class="btn ghost icon-only" data-modal-close title="关闭">${icon("x")}</button></div>
     <div class="modal-body"><div class="skeleton" style="height:220px"></div></div>`,
  );
  try {
    const data = await api(`/api/file?path=${encodeURIComponent(path)}`);
    if (state.modal !== "file") {
      // modal may have been closed; still render if open
    }
    const body = data.directory
      ? `<div class="callout">目录：${esc(data.path)}<br/>${(data.entries || []).map((e) => `${esc(e.type === "directory" ? "📁" : "📄")} ${esc(e.name)}`).join("<br/>")}</div>`
      : `<pre class="file-pre">${esc(data.content || "")}</pre>`;
    showModal(
      `<div class="modal-head">
        <div class="modal-title">${icon("file")} ${esc(data.path || path)}</div>
        <button class="btn ghost icon-only" data-modal-close title="关闭">${icon("x")}</button>
      </div>
      <div class="modal-body">
        <div class="inline-row" style="margin-bottom:10px">
          <span class="chip">${data.size ?? 0} 字节</span>
          ${data.truncated ? '<span class="chip" style="color:#fcd34d">已截断，仅显示前 256KB</span>' : ""}
          ${data.binary ? '<span class="chip">二进制</span>' : ""}
        </div>
        ${body}
      </div>
      <div class="modal-foot"><button class="btn ghost" data-modal-close>关闭</button></div>`,
    );
    state.modal = "file";
  } catch (error) {
    showModal(
      `<div class="modal-head"><div class="modal-title">无法预览文件</div><button class="btn ghost icon-only" data-modal-close>${icon("x")}</button></div>
       <div class="modal-body"><div class="banner error" style="margin:0">${icon("alert")}<div><div class="banner-title">读取失败</div><div class="banner-text">${esc(error.message)}</div></div></div></div>
       <div class="modal-foot"><button class="btn ghost" data-modal-close>关闭</button></div>`,
    );
    state.modal = "file";
  }
}

function openResetModal(stepId) {
  const detail = state.taskDetail;
  const step = detail?.state?.steps?.find((s) => s.id === stepId);
  if (!step) return;
  const exhausted = (step.retry_count || 0) >= (step.max_retries ?? 0);
  showModal(
    `<div class="modal-head">
      <div class="modal-title">${icon("refresh")} 重置步骤 ${esc(stepId)}</div>
      <button class="btn ghost icon-only" data-modal-close>${icon("x")}</button>
    </div>
    <div class="modal-body">
      <p class="muted" style="margin-top:0">将步骤恢复为 <code>PENDING</code>，清空当前摘要与产物登记（历史保留），然后可重新委派同一员工线程执行。</p>
      <div class="form-stack" style="gap:10px">
        <label class="check-chip" style="font-family:var(--sans);padding:8px 10px;align-items:flex-start">
          <input type="checkbox" id="reset-dependents" checked/>
          <span>同时重置所有下游步骤（<code>--reset-dependents</code>）<br/><span class="faint" style="font-size:11px">依赖此步骤的下游步骤会失效并重新等待执行</span></span>
        </label>
        <label class="check-chip" style="font-family:var(--sans);padding:8px 10px;align-items:flex-start">
          <input type="checkbox" id="reset-retries" ${exhausted || step.status === "BLOCKED" ? "checked" : ""}/>
          <span>将该步骤的 retry_count 归零（<code>--reset-retries</code>）<br/><span class="faint" style="font-size:11px">当前 retry_count：${step.retry_count || 0}/${step.max_retries ?? 0}；下游步骤的重试计数默认保留</span></span>
        </label>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-modal-close>取消</button>
      <button class="btn warn" data-action="confirm-reset" data-step="${esc(stepId)}">${icon("refresh")} 确认重置</button>
    </div>`,
    { size: "sm" },
  );
  state.modal = "reset";
}

async function handleAction(action, el) {
  switch (action) {
    case "new-task":
      location.hash = "#/new";
      return;
    case "refresh":
      await refreshCurrent(true);
      return;
    case "view-file":
      await openFileModal(el.dataset.path || "");
      return;
    case "open-reset":
      openResetModal(el.dataset.step);
      return;
    case "confirm-reset": {
      const taskId = state.route.id;
      const resetDependents = Boolean($("#reset-dependents")?.checked);
      const resetRetries = Boolean($("#reset-retries")?.checked);
      el.disabled = true;
      try {
        const detail = await api(`/api/tasks/${encodeURIComponent(taskId)}/reset`, {
          method: "POST",
          body: { step: el.dataset.step, resetDependents, resetRetries },
        });
        state.taskDetail = detail;
        closeModal();
        toast(`已重置步骤 ${el.dataset.step}`, "success");
        renderTaskDetailPage();
        renderChrome();
      } catch (error) {
        toast(`重置失败：${error.message}`, "error", 5000);
        el.disabled = false;
      }
      return;
    }
    case "run-task": {
      const taskId = el.dataset.task || state.route.id;
      el.disabled = true;
      try {
        const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/run`, { method: "POST" });
        toast(res.alreadyRunning ? "自动推进已在运行中" : "已开始自动推进", "success");
        startPolling();
        await pollTask(true);
      } catch (error) {
        toast(`无法开始自动推进：${error.message}`, "error", 5000);
        el.disabled = false;
      }
      return;
    }
    case "stop-task": {
      const taskId = el.dataset.task || state.route.id;
      try {
        await api(`/api/tasks/${encodeURIComponent(taskId)}/stop`, { method: "POST" });
        toast("已请求停止自动推进（当前等待结束后暂停）", "warn");
        await pollTask(true);
      } catch (error) {
        toast(`停止失败：${error.message}`, "error");
      }
      return;
    }
    case "approval": {
      const taskId = el.dataset.task || state.route.id;
      const decision = el.dataset.decision;
      const note = state.noteDrafts[taskId] || "";
      el.disabled = true;
      try {
        const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/approve`, {
          method: "POST",
          body: { decision, note },
        });
        delete state.noteDrafts[taskId];
        if (res.warning) toast(res.warning, "warn", 6000);
        else toast(decision === "approved" ? "已批准，自动推进恢复" : "已拒绝，任务阻塞", decision === "approved" ? "success" : "warn");
        await pollTask(true);
      } catch (error) {
        toast(`审批处理失败：${error.message}`, "error", 5000);
        el.disabled = false;
      }
      return;
    }
    case "filter-tasks":
      state.taskFilter = el.dataset.filter || "all";
      render();
      return;
    case "pick-template":
      applyTemplate(el.dataset.template);
      return;
    case "add-employee": {
      const draft = state.planDraft;
      let i = draft.employees.length + 1;
      while (draft.employees.some((e) => e.id === `employee-${i}`)) i += 1;
      draft.employees.push({ id: `employee-${i}`, name: `员工 ${i}`, role_file: `.agents/roles/employee-${i}.md` });
      renderNewTaskPage();
      bindNewTaskEvents();
      updateNewTaskPreview();
      fillIcons($("#view"));
      return;
    }
    case "remove-employee": {
      const draft = state.planDraft;
      const idx = Number(el.dataset.index);
      if (draft.employees.length <= 1) return;
      const [removed] = draft.employees.splice(idx, 1);
      for (const step of draft.steps) {
        if (step.employee === removed.id) step.employee = draft.employees[0]?.id || "";
      }
      renderNewTaskPage();
      bindNewTaskEvents();
      updateNewTaskPreview();
      fillIcons($("#view"));
      return;
    }
    case "add-step": {
      const draft = state.planDraft;
      let i = draft.steps.length + 1;
      while (draft.steps.some((s) => s.id === `step-${i}`)) i += 1;
      draft.steps.push({
        id: `step-${i}`,
        title: `步骤 ${i}`,
        employee: draft.employees[0]?.id || "",
        depends_on: draft.steps.length ? [draft.steps[draft.steps.length - 1].id] : [],
        instructions: "",
        inputs: [],
        outputs: [`.agent-flow/<task_id>/handoffs/step-${i}.md`],
        acceptance: [],
        max_retries: 2,
      });
      renderNewTaskPage();
      bindNewTaskEvents();
      updateNewTaskPreview();
      fillIcons($("#view"));
      return;
    }
    case "remove-step": {
      const draft = state.planDraft;
      const idx = Number(el.dataset.index);
      if (draft.steps.length <= 1) return;
      const [removed] = draft.steps.splice(idx, 1);
      for (const step of draft.steps) {
        step.depends_on = (step.depends_on || []).filter((d) => d !== removed.id);
      }
      renderNewTaskPage();
      bindNewTaskEvents();
      updateNewTaskPreview();
      fillIcons($("#view"));
      return;
    }
    case "create-task":
      await handleCreateTask(el);
      return;
    case "bootstrap-workspace": {
      el.disabled = true;
      try {
        const body = {};
        if (state.route.name === "settings") {
          const wsInput = $("#cfg-workspace")?.value.trim();
          if (wsInput) body.workspaceRoot = wsInput;
        }
        const res = await api("/api/workspace/bootstrap", { method: "POST", body });
        const created = res.created || [];
        state.bootstrapNotice = created.length ? `已创建/补齐 ${created.length} 个文件` : "示例文件已存在，无需创建";
        toast(created.length ? `已初始化工作区：创建/补齐 ${created.length} 个文件` : "示例角色与模板已存在", "success", 4500);
        if (state.route.name === "employees") {
          state.employees = await api("/api/employees");
          render();
        } else if (state.route.name === "settings") {
          renderChrome();
          el.disabled = false;
        } else if (state.route.name === "new") {
          // keep form values; just refresh icons / toast
          el.disabled = false;
          fillIcons($("#view"));
        } else {
          el.disabled = false;
        }
      } catch (error) {
        toast(`初始化失败：${error.message}`, "error", 5000);
        el.disabled = false;
      }
      return;
    }
    case "save-settings":
      await saveSettings(el);
      return;
    case "test-t3":
      await testT3Connection();
      return;
    case "toggle-step": {
      // collapse/expand step body for compact reading
      const card = el.closest(".step-card");
      const body = card?.querySelector(".step-body");
      if (body) body.classList.toggle("hidden");
      return;
    }
    default:
      return;
  }
}

/* ---------- Global events ---------- */
function bindGlobalEvents() {
  document.addEventListener("click", async (event) => {
    const closeTarget = event.target.closest("[data-modal-close]");
    if (closeTarget) {
      event.preventDefault();
      closeModal();
      return;
    }
    if (event.target.classList?.contains("modal-backdrop")) {
      closeModal();
      return;
    }
    const actionEl = event.target.closest("[data-action]");
    if (actionEl) {
      if (actionEl.tagName === "A" && actionEl.getAttribute("href") === "#") event.preventDefault();
      event.preventDefault();
      await handleAction(actionEl.dataset.action, actionEl, event);
      return;
    }
    const dagNode = event.target.closest("[data-dag-action='locate-step']");
    if (dagNode) {
      const stepId = dagNode.dataset.stepId;
      for (const n of $$(".dag-node", dagNode.closest("[data-dag-canvas]"))) n.classList.remove("selected");
      dagNode.classList.add("selected");
      const card = document.getElementById(`step-card-${stepId}`);
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "center" });
        card.classList.add("highlight");
        for (const c of $$(".step-card")) if (c !== card) c.classList.remove("highlight");
        setTimeout(() => card.classList.remove("highlight"), 1800);
      }
    }
  });

  $("#refresh-btn")?.addEventListener("click", () => refreshCurrent(true));
  window.addEventListener("hashchange", () => handleRoute());
  window.addEventListener("resize", () => {
    if (state.route.name === "task" || state.route.name === "new") drawAllDags();
  });
  document.addEventListener("focusout", () => {
    setTimeout(() => {
      if (isFormFocused()) return;
      if (state.route.name === "task" && state.taskDetail) {
        const active = document.activeElement;
        if (active && active.closest && active.closest("#view")) return;
        renderTaskDetailPage();
      }
    }, 80);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.modal) closeModal();
  });
}

async function init() {
  bindGlobalEvents();
  await reloadConfigAndT3();
  await loadTemplates();
  await handleRoute();
}

init().catch((error) => {
  const view = $("#view");
  if (view) {
    view.innerHTML = `<div class="banner error">${icon("alert")}<div><div class="banner-title">控制台初始化失败</div><div class="banner-text">${esc(error.message)}</div><div class="banner-actions"><button class="btn sm primary" onclick="location.reload()">重新加载</button></div></div></div>`;
    fillIcons(view);
  }
});
