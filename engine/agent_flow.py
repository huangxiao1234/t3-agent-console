#!/usr/bin/env python3
"""Agent Flow generic workflow engine.

A file-driven, N-employee, DAG-based collaboration state helper.
It is independent of any specific domain or verification adapter.

Core ideas:
  - The orchestrator decides the employee set and the dependency graph per task.
  - Employees are reusable threads tracked in a registry (managed by the orchestrator).
  - All long content lives in handoff files; employees return 4-line summaries.
  - This CLI deterministically manages STATE.json: planning, DAG validation,
    ready-step calculation, step start/finish, retries, approval, reset and checks.

Python 3.9+, standard library only.
"""

from __future__ import annotations

import argparse
import json
import os
import posixpath
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

SCHEMA_VERSION = 2
TASK_STATUSES = ("INIT", "RUNNING", "WAITING_APPROVAL", "BLOCKED", "DONE")
STEP_STATUSES = ("PENDING", "RUNNING", "PASS", "BLOCKED", "SKIPPED")
STEP_RESULTS = ("PASS", "FAIL", "BLOCKED", "SKIP")
REGISTRY_STATUSES = ("uninitialized", "active", "retired")
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
STEP_SCHEMA = json.loads(Path(__file__).with_name("step.schema.json").read_text(encoding="utf-8"))
STEP_FIELDS = STEP_SCHEMA["properties"]
PLAN_STEP_KEYS = set(STEP_FIELDS)
CONTEXT_POLICIES = set(STEP_FIELDS["context_policy"]["enum"])
OUTPUT_POLICIES = set(STEP_FIELDS["output_policy"]["enum"])
KNOWLEDGE_MODES = set(STEP_FIELDS["knowledge_mode"]["enum"])
STEP_DEFAULTS = {key: field["default"] for key, field in STEP_FIELDS.items() if "default" in field}


class FlowError(Exception):
    """User-facing workflow error."""


def utcnow() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_nonempty_str(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _validate_id(value: Any, label: str) -> str:
    if not isinstance(value, str) or not ID_RE.match(value):
        raise FlowError(
            f"{label} 必须匹配 [A-Za-z0-9][A-Za-z0-9_.-]*，当前为: {value!r}"
        )
    return value


def _validate_output_path(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise FlowError(f"{label} 必须是非空路径字符串")
    text = value.strip()
    if os.path.isabs(text) or posixpath.isabs(text) or text.startswith("~"):
        raise FlowError(f"{label} 必须是工作区内相对路径，不能是绝对路径: {value!r}")
    normalized = posixpath.normpath(text.replace("\\", "/"))
    if normalized in (".", "..") or normalized.startswith("../"):
        raise FlowError(f"{label} 不允许越出工作区: {value!r}")
    return text


def _string_list(value: Any, label: str) -> List[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
        raise FlowError(f"{label} 必须是字符串或字符串列表")
    return list(value)


def write_json_atomic(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=path.name + ".", suffix=".tmp", dir=str(path.parent)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def read_json(path: Path, label: str) -> Any:
    if not path.is_file():
        raise FlowError(f"{label} 不存在: {path}")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise FlowError(f"{label} 不是合法 JSON: {path}: {exc}") from exc
    except OSError as exc:
        raise FlowError(f"无法读取 {label}: {path}: {exc}") from exc


def state_path(task_dir: str) -> Path:
    return Path(task_dir) / "STATE.json"


def load_state(task_dir: str) -> Dict[str, Any]:
    path = state_path(task_dir)
    data = read_json(path, "STATE.json")
    if not isinstance(data, dict):
        raise FlowError(f"STATE.json 顶层必须是对象: {path}")
    return data


def save_state(task_dir: str, state: Dict[str, Any]) -> None:
    state["state_version"] = int(state.get("state_version") or 0) + 1
    state["updated_at"] = utcnow()
    write_json_atomic(state_path(task_dir), state)


def _new_step_state(spec: Dict[str, Any], default_max_retries: int) -> Dict[str, Any]:
    max_retries = spec.get("max_retries")
    if max_retries is None:
        max_retries = default_max_retries
    return {
        "id": spec["id"],
        "title": spec["title"],
        "employee": spec["employee"],
        "depends_on": list(spec["depends_on"]),
        "instructions": spec["instructions"],
        "inputs": list(spec["inputs"]),
        "outputs": list(spec["outputs"]),
        "acceptance": list(spec["acceptance"]),
        "max_retries": max_retries,
        "context_policy": spec.get("context_policy", STEP_DEFAULTS["context_policy"]),
        "role_file": spec.get("role_file", STEP_DEFAULTS["role_file"]),
        "output_policy": spec.get("output_policy", STEP_DEFAULTS["output_policy"]),
        "knowledge_mode": spec.get("knowledge_mode", STEP_DEFAULTS["knowledge_mode"]),
        "knowledge_dirs": list(spec.get("knowledge_dirs", STEP_DEFAULTS["knowledge_dirs"])),
        "status": "PENDING",
        "attempt": 0,
        "retry_count": 0,
        "last_result": None,
        "summary": None,
        "artifacts": [],
        "failure_class": None,
        "started_at": None,
        "finished_at": None,
        "dispatch_id": None,
    }


def normalize_plan(plan_data: Any, default_max_retries: int) -> List[Dict[str, Any]]:
    """Validate a plan document and return normalized step definitions."""
    if isinstance(plan_data, dict):
        unknown_top = sorted(set(plan_data) - {"steps", "employees", "description"})
        if unknown_top:
            raise FlowError(f"计划顶层含未知字段: {', '.join(unknown_top)}")
        if "description" in plan_data and not isinstance(plan_data["description"], str):
            raise FlowError("计划 description 必须是字符串")
        raw_steps = plan_data.get("steps")
    elif isinstance(plan_data, list):
        raw_steps = plan_data
    else:
        raise FlowError("计划文件必须是数组，或含 steps 数组的对象")
    if not isinstance(raw_steps, list) or not raw_steps:
        raise FlowError("计划至少需要 1 个 step")

    normalized: List[Dict[str, Any]] = []
    seen: set = set()
    for index, raw in enumerate(raw_steps, start=1):
        where = f"steps[{index}]"
        if not isinstance(raw, dict):
            raise FlowError(f"{where} 必须是对象")
        unknown = sorted(set(raw) - PLAN_STEP_KEYS)
        if unknown:
            raise FlowError(f"{where} 含未知字段: {', '.join(unknown)}")
        step_id = _validate_id(raw.get("id"), f"{where}.id")
        if step_id in seen:
            raise FlowError(f"step id 重复: {step_id}")
        seen.add(step_id)

        employee = _validate_id(raw.get("employee"), f"{where}.employee")
        title = raw.get("title", step_id)
        if not isinstance(title, str) or not title.strip():
            raise FlowError(f"{where}.title 必须是非空字符串")
        title = title.strip()

        depends_raw = raw.get("depends_on", [])
        if not isinstance(depends_raw, list) or not all(
            isinstance(dep, str) for dep in depends_raw
        ):
            raise FlowError(f"{where}.depends_on 必须是字符串列表")
        depends_on: List[str] = []
        for dep in depends_raw:
            _validate_id(dep, f"{where}.depends_on")
            if dep == step_id:
                raise FlowError(f"step {step_id} 不能依赖自身")
            if dep not in depends_on:
                depends_on.append(dep)

        instructions = raw.get("instructions", "")
        if not isinstance(instructions, str):
            raise FlowError(f"{where}.instructions 必须是字符串")
        inputs = _string_list(raw.get("inputs", []), f"{where}.inputs")
        outputs = _string_list(raw.get("outputs", []), f"{where}.outputs")
        outputs = [
            _validate_output_path(item, f"{where}.outputs[{idx}]")
            for idx, item in enumerate(outputs)
        ]
        acceptance_raw = raw.get("acceptance", [])
        acceptance = _string_list(acceptance_raw, f"{where}.acceptance")

        max_retries = raw.get("max_retries", None)
        if max_retries is not None:
            if not _is_int(max_retries) or max_retries < 0:
                raise FlowError(f"{where}.max_retries 必须是非负整数")
        effective_retries = (
            default_max_retries if max_retries is None else max_retries
        )
        context_policy = raw.get("context_policy", STEP_DEFAULTS["context_policy"])
        if not isinstance(context_policy, str) or context_policy not in CONTEXT_POLICIES:
            raise FlowError(
                f"{where}.context_policy 必须是 {', '.join(sorted(CONTEXT_POLICIES))} 之一"
            )
        role_file = raw.get("role_file", STEP_DEFAULTS["role_file"])
        if not isinstance(role_file, str):
            raise FlowError(f"{where}.role_file 必须是字符串")
        role_file = role_file.strip()
        output_policy = raw.get("output_policy", STEP_DEFAULTS["output_policy"])
        if not isinstance(output_policy, str) or output_policy not in OUTPUT_POLICIES:
            raise FlowError(f"{where}.output_policy 必须是 compat 或 strict")
        knowledge_mode = raw.get("knowledge_mode", STEP_DEFAULTS["knowledge_mode"])
        if not isinstance(knowledge_mode, str) or knowledge_mode not in KNOWLEDGE_MODES:
            raise FlowError(
                f"{where}.knowledge_mode 必须是 {', '.join(sorted(KNOWLEDGE_MODES))} 之一"
            )
        raw_kdirs = _string_list(raw.get("knowledge_dirs", []), f"{where}.knowledge_dirs")
        knowledge_dirs = [
            _validate_id(item.strip(), f"{where}.knowledge_dirs[{idx}]")
            for idx, item in enumerate(raw_kdirs)
        ]

        normalized.append(
            {
                "id": step_id,
                "title": title,
                "employee": employee,
                "depends_on": depends_on,
                "instructions": instructions,
                "inputs": inputs,
                "outputs": outputs,
                "acceptance": acceptance,
                "max_retries": effective_retries,
                "context_policy": context_policy,
                "role_file": role_file,
                "output_policy": output_policy,
                "knowledge_mode": knowledge_mode,
                "knowledge_dirs": knowledge_dirs,
            }
        )

    validate_graph(normalized)
    normalize_plan_employees(plan_data, normalized)
    return normalized


def normalize_plan_employees(
    plan_data: Any, steps: Sequence[Dict[str, Any]]
) -> Dict[str, Dict[str, Any]]:
    """Validate optional plan.employees declarations and return normalized metadata."""
    if not isinstance(plan_data, dict):
        return {}
    raw = plan_data.get("employees")
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise FlowError("计划 employees 必须是对象（employee_id -> 元数据）")
    allowed = {"name", "role", "role_file", "description", "knowledge_mode", "knowledge_dirs", "environmentId"}
    result: Dict[str, Dict[str, Any]] = {}
    for employee_id, meta in raw.items():
        _validate_id(employee_id, "employees.<id>")
        if not isinstance(meta, dict):
            raise FlowError(f"employees.{employee_id} 必须是对象")
        unknown = sorted(set(meta) - allowed)
        if unknown:
            raise FlowError(
                f"employees.{employee_id} 含未知字段: {', '.join(unknown)}"
            )
        role_file = meta.get("role_file")
        if role_file is not None and not _is_nonempty_str(role_file):
            raise FlowError(f"employees.{employee_id}.role_file 必须是非空字符串")
        name = meta.get("name", meta.get("role", employee_id))
        if not _is_nonempty_str(name):
            raise FlowError(f"employees.{employee_id}.name 必须是非空字符串")
        description = meta.get("description", "")
        if not isinstance(description, str):
            raise FlowError(f"employees.{employee_id}.description 必须是字符串")
        emp_entry: Dict[str, Any] = {
            "name": name,
            "role_file": role_file,
            "description": description,
        }
        if "knowledge_mode" in meta and meta["knowledge_mode"] is not None:
            km = meta["knowledge_mode"]
            if not isinstance(km, str) or km not in KNOWLEDGE_MODES:
                raise FlowError(
                    f"employees.{employee_id}.knowledge_mode 必须是 {', '.join(sorted(KNOWLEDGE_MODES))} 之一"
                )
            emp_entry["knowledge_mode"] = km
        if "knowledge_dirs" in meta and meta["knowledge_dirs"] is not None:
            kdirs = _string_list(meta["knowledge_dirs"], f"employees.{employee_id}.knowledge_dirs")
            emp_entry["knowledge_dirs"] = [
                _validate_id(item.strip(), f"employees.{employee_id}.knowledge_dirs[{idx}]")
                for idx, item in enumerate(kdirs)
            ]
        if "environmentId" in meta and meta["environmentId"] is not None:
            env_id = meta["environmentId"]
            if not isinstance(env_id, str):
                raise FlowError(f"employees.{employee_id}.environmentId 必须是字符串")
            emp_entry["environmentId"] = env_id.strip()
        result[employee_id] = emp_entry
    if result:
        step_employees = {step["employee"] for step in steps}
        undeclared = sorted(step_employees - set(result))
        if undeclared:
            raise FlowError(
                "steps 引用了未在计划 employees 中声明的员工: "
                + ", ".join(undeclared)
            )
    return result


def validate_graph(steps: Sequence[Dict[str, Any]]) -> None:
    ids = {step["id"] for step in steps}
    for step in steps:
        for dep in step.get("depends_on", []):
            if dep not in ids:
                raise FlowError(f"step {step['id']} 依赖不存在的 step: {dep}")

    # DFS color: 0=unvisited, 1=visiting, 2=done
    color: Dict[str, int] = {step_id: 0 for step_id in ids}
    stack: List[str] = []
    by_id = {step["id"]: step for step in steps}

    def visit(node: str) -> None:
        color[node] = 1
        stack.append(node)
        for dep in by_id[node].get("depends_on", []):
            if color[dep] == 1:
                cycle = stack[stack.index(dep) :] + [dep]
                raise FlowError("step 依赖存在环: " + " -> ".join(cycle))
            if color[dep] == 0:
                visit(dep)
        stack.pop()
        color[node] = 2

    for step in steps:
        if color[step["id"]] == 0:
            visit(step["id"])


def _step_map(state: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    steps = state.get("steps")
    if not isinstance(steps, list):
        raise FlowError("STATE.json 中 steps 必须是数组")
    result: Dict[str, Dict[str, Any]] = {}
    for step in steps:
        if not isinstance(step, dict) or "id" not in step:
            raise FlowError("STATE.json 存在非法 step 条目")
        result[step["id"]] = step
    return result


def _get_step(state: Dict[str, Any], step_id: str) -> Dict[str, Any]:
    steps = _step_map(state)
    if step_id not in steps:
        raise FlowError(f"step 不存在: {step_id}")
    return steps[step_id]


def _dependency_satisfied(dep_status: Any) -> bool:
    return dep_status in ("PASS", "SKIPPED")


def _ready_steps(state: Dict[str, Any]) -> List[Dict[str, Any]]:
    by_id = _step_map(state)
    ready: List[Dict[str, Any]] = []
    for step in state.get("steps", []):
        if step.get("status") != "PENDING":
            continue
        deps = step.get("depends_on", [])
        if all(
            dep in by_id and _dependency_satisfied(by_id[dep].get("status"))
            for dep in deps
        ):
            ready.append(step)
    return ready


def _all_steps_complete(state: Dict[str, Any]) -> bool:
    steps = state.get("steps", [])
    if not steps:
        return False
    return all(step.get("status") in ("PASS", "SKIPPED") for step in steps)


def _append_history(state: Dict[str, Any], entry: Dict[str, Any]) -> None:
    history = state.setdefault("history", [])
    if not isinstance(history, list):
        history = []
        state["history"] = history
    history.append(entry)


def _set_status(state: Dict[str, Any], status: str) -> None:
    state["status"] = status


def _refresh_task_status(state: Dict[str, Any]) -> None:
    """Refresh task status from approval/steps when not explicitly blocked."""
    approval = state.get("approval") or {}
    if approval.get("pending"):
        _set_status(state, "WAITING_APPROVAL")
        return
    if state.get("status") in ("INIT", "BLOCKED", "DONE", "WAITING_APPROVAL"):
        return
    if _all_steps_complete(state):
        _set_status(state, "DONE")
    else:
        _set_status(state, "RUNNING")


def _emit(data: Dict[str, Any], as_json: bool, lines: List[str]) -> None:
    if as_json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
    else:
        print("\n".join(lines))


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------


def cmd_init(args: argparse.Namespace) -> int:
    task_id = _validate_id(args.task_id, "task_id")
    if not args.request or not args.request.strip():
        raise FlowError("--request 不能为空")
    if not _is_int(args.max_retries) or args.max_retries < 0:
        raise FlowError("--max-retries 必须是非负整数")
    task_dir = Path(args.task_dir)
    path = task_dir / "STATE.json"
    if path.exists() and not args.force:
        raise FlowError(f"STATE.json 已存在，拒绝覆盖（如需重建用新的 task_id 或显式 --force）: {path}")

    now = utcnow()
    state: Dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "task_id": task_id,
        "request": args.request.strip(),
        "status": "INIT",
        "task_dir": str(task_dir),
        "max_retries": args.max_retries,
        "created_at": now,
        "updated_at": now,
        "state_version": 1,
        "plan_version": 0,
        "plan_employees": {},
        "steps": [],
        "plan_history": [],
        "history": [],
        "approval": {
            "pending": False,
            "step": None,
            "reason": None,
            "requested_at": None,
            "resolved_at": None,
            "decision": None,
            "note": None,
        },
        "last_error": None,
    }

    if args.plan:
        plan_data = read_json(Path(args.plan), "计划文件")
        _apply_plan(state, plan_data, replace=False, now=now)
    write_json_atomic(path, state)
    _emit(
        {
            "task_id": task_id,
            "task_dir": str(task_dir),
            "task_status": state["status"],
            "steps": [step["id"] for step in state["steps"]],
        },
        args.json,
        [
            f"initialized task {task_id} at {task_dir} (status={state['status']})",
            f"steps: {', '.join(s['id'] for s in state['steps']) or '(none)'}",
        ],
    )
    return 0


def _apply_plan(
    state: Dict[str, Any],
    plan_data: Any,
    replace: bool,
    now: str,
) -> List[Dict[str, Any]]:
    default_retries = state.get("max_retries", 3)
    if not _is_int(default_retries) or default_retries < 0:
        default_retries = 3
    specs = normalize_plan(plan_data, default_retries)
    employees_meta = normalize_plan_employees(plan_data, specs)

    old_steps = state.get("steps") or []
    old_by_id = {step.get("id"): step for step in old_steps if isinstance(step, dict)}
    if old_steps and not replace:
        raise FlowError("任务已有 steps；如需替换计划请传 --replace")
    if replace and any(step.get("status") == "RUNNING" for step in old_steps):
        raise FlowError("存在 RUNNING 的 step，不能替换计划；请先等待/结束运行中的步骤")

    preserved = 0
    changed_roots: List[str] = []
    budget_updated: List[str] = []
    next_version = int(state.get("plan_version") or 0) + 1
    new_steps: List[Dict[str, Any]] = []
    for spec in specs:
        existing = old_by_id.get(spec["id"])
        employee = spec["employee"]
        old_meta = (state.get("plan_employees") or {}).get(employee, {})
        new_meta = employees_meta.get(employee, {})
        same_role = bool(spec.get("role_file")) or old_meta.get("role_file") == new_meta.get("role_file")
        if existing is not None and same_role and _step_definition_matches(existing, spec):
            if existing.get("max_retries") != spec.get("max_retries"):
                # Retry budget is an execution control, not part of the step's
                # work definition. Update it without invalidating completed work.
                existing["max_retries"] = spec.get("max_retries")
                budget_updated.append(spec["id"])
            new_steps.append(existing)
            preserved += 1
        else:
            if existing is not None:
                changed_roots.append(spec["id"])
                _append_history(
                    state,
                    {
                        "step_id": spec["id"],
                        "employee": existing.get("employee"),
                        "attempt": int(existing.get("attempt") or 0),
                        "result": "RESET",
                        "failure_class": None,
                        "summary": f"plan v{next_version} changed step definition",
                        "artifacts": [],
                        "retry_count": int(existing.get("retry_count") or 0),
                        "task_status": state.get("status"),
                        "recorded_at": now,
                    },
                )
            new_steps.append(_new_step_state(spec, default_retries))

    # Any successor in the new graph must be re-evaluated when an upstream step's
    # execution semantics changed. Independent branches keep their progress.
    spec_by_id = {spec["id"]: spec for spec in specs}
    changed_set = set(changed_roots)
    invalidated_ids: List[str] = []
    for root_id in changed_roots:
        for dependent_id in _collect_dependents(new_steps, root_id):
            if dependent_id not in old_by_id:
                # Brand-new steps are already fresh and have no prior result to invalidate.
                continue
            if dependent_id in changed_set or dependent_id in invalidated_ids:
                continue
            invalidated_ids.append(dependent_id)
    for index, step in enumerate(new_steps):
        if step["id"] not in invalidated_ids:
            continue
        spec = spec_by_id[step["id"]]
        _append_history(
            state,
            {
                "step_id": step["id"],
                "employee": step.get("employee"),
                "attempt": int(step.get("attempt") or 0),
                "result": "RESET",
                "failure_class": None,
                "summary": f"plan v{next_version} invalidated by upstream change",
                "artifacts": [],
                "retry_count": int(step.get("retry_count") or 0),
                "task_status": state.get("status"),
                "recorded_at": now,
            },
        )
        new_steps[index] = _new_step_state(spec, default_retries)

    state["steps"] = new_steps
    state["plan_employees"] = employees_meta
    state["plan_version"] = next_version
    plan_history = state.setdefault("plan_history", [])
    if not isinstance(plan_history, list):
        plan_history = []
        state["plan_history"] = plan_history
    plan_history.append(
        {
            "version": state["plan_version"],
            "applied_at": now,
            "replaced": bool(old_steps),
            "step_ids": [step["id"] for step in new_steps],
            "employee_ids": sorted({step["employee"] for step in new_steps}),
            "preserved_step_ids": [
                step["id"]
                for step in new_steps
                if step["id"] in old_by_id
                and step["id"] not in changed_set
                and step["id"] not in invalidated_ids
            ],
            "changed_step_ids": changed_roots,
            "invalidated_step_ids": invalidated_ids,
            "budget_updated_step_ids": budget_updated,
        }
    )
    approval = state.get("approval") or {}
    if approval.get("pending"):
        _set_status(state, "WAITING_APPROVAL")
    elif _all_steps_complete(state):
        _set_status(state, "DONE")
        state["last_error"] = None
    elif any(step.get("status") == "BLOCKED" for step in new_steps):
        _set_status(state, "BLOCKED")
    else:
        _set_status(state, "RUNNING")
        state["last_error"] = None
    return new_steps


def _step_definition_matches(existing: Dict[str, Any], spec: Dict[str, Any]) -> bool:
    # All normalized work fields invalidate results by default. Retry budget
    # is updated in place by _apply_plan. Old states predate some defaults.
    return all(
        existing.get(key, STEP_DEFAULTS.get(key)) == value
        for key, value in spec.items() if key not in {"id", "max_retries"}
    )


def cmd_plan(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    plan_data = read_json(Path(args.plan), "计划文件")
    before = [step.get("id") for step in state.get("steps", [])]
    now = utcnow()
    steps = _apply_plan(state, plan_data, replace=args.replace, now=now)
    save_state(args.task_dir, state)
    _emit(
        {
            "task_id": state.get("task_id"),
            "task_status": state["status"],
            "plan_version": state["plan_version"],
            "steps": [
                {
                    "id": step["id"],
                    "employee": step["employee"],
                    "depends_on": step["depends_on"],
                    "status": step["status"],
                }
                for step in steps
            ],
        },
        args.json,
        [
            f"plan v{state['plan_version']} applied to {state.get('task_id')} "
            f"(status={state['status']})",
            f"steps: {', '.join(s['id'] for s in steps)}",
            f"replaced previous steps: {', '.join(before) if before else '(none)'}",
        ],
    )
    return 0


def cmd_ready(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    approval = state.get("approval") or {}
    ready = (
        _ready_steps(state)
        if state.get("status") == "RUNNING" and not approval.get("pending")
        else []
    )
    payload = {
        "task_id": state.get("task_id"),
        "task_status": state.get("status"),
        "approval_pending": bool(approval.get("pending")),
        "ready": ready,
    }
    lines = [
        f"task {state.get('task_id')} status={state.get('status')} "
        f"ready={len(ready)}"
    ]
    for step in ready:
        lines.append(
            f"- {step['id']} | employee={step['employee']} | "
            f"deps={','.join(step.get('depends_on', [])) or '-'} | "
            f"{step.get('title', '')}"
        )
    if not ready:
        lines.append("(none)")
    _emit(payload, args.json, lines)
    return 0


def cmd_start(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    step = _get_step(state, args.step)
    approval = state.get("approval") or {}
    if approval.get("pending"):
        raise FlowError("存在待审批事项，先 resolve-approval 再继续")
    if state.get("status") != "RUNNING":
        raise FlowError(f"任务状态为 {state.get('status')}，只有 RUNNING 可以 start step")
    if step.get("status") != "PENDING":
        raise FlowError(f"step {args.step} 状态为 {step.get('status')}，只有 PENDING 可以 start")
    by_id = _step_map(state)
    for dep in step.get("depends_on", []):
        if dep not in by_id:
            raise FlowError(f"step {args.step} 依赖不存在的 step: {dep}")
        if not _dependency_satisfied(by_id[dep].get("status")):
            raise FlowError(
                f"step {args.step} 的前置依赖 {dep} 尚未完成 "
                f"(status={by_id[dep].get('status')})"
            )
    for other in state.get("steps", []):
        if (
            other.get("id") != args.step
            and other.get("status") == "RUNNING"
            and other.get("employee") == step.get("employee")
        ):
            raise FlowError(
                f"员工 {step.get('employee')} 正在运行 step {other.get('id')}，"
                "同一员工线程不能并发执行多个 step"
            )

    now = utcnow()
    step["status"] = "RUNNING"
    step["attempt"] = int(step.get("attempt") or 0) + 1
    step["dispatch_id"] = (getattr(args, "dispatch_id", "") or "").strip() or None
    step["started_at"] = now
    step["finished_at"] = None
    save_state(args.task_dir, state)
    _emit(
        {
            "task_id": state.get("task_id"),
            "task_status": state.get("status"),
            "step_id": step["id"],
            "step_status": step["status"],
            "employee": step["employee"],
            "attempt": step["attempt"],
            "dispatch_id": step.get("dispatch_id"),
        },
        args.json,
        [
            f"started step {step['id']} (employee={step['employee']}, "
            f"attempt={step['attempt']}/{step['max_retries'] + 1})"
        ],
    )
    return 0


def _finish_history_entry(
    state: Dict[str, Any],
    step: Dict[str, Any],
    result: str,
    summary: str,
    artifacts: List[str],
    failure_class: Optional[str],
    now: str,
) -> None:
    _append_history(
        state,
        {
            "step_id": step["id"],
            "employee": step["employee"],
            "attempt": int(step.get("attempt") or 0),
            "result": result,
            "failure_class": failure_class,
            "summary": summary,
            "artifacts": list(artifacts),
            "retry_count": int(step.get("retry_count") or 0),
            "dispatch_id": step.get("dispatch_id"),
            "task_status": state.get("status"),
            "recorded_at": now,
        },
    )


def cmd_finish(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    step = _get_step(state, args.step)
    result = args.result
    summary = (args.summary or "").strip()
    if not summary:
        raise FlowError("--summary 不能为空")
    if result not in STEP_RESULTS:
        raise FlowError(f"未知 result: {result}")
    approval = state.get("approval") or {}
    if approval.get("pending"):
        raise FlowError("存在待审批事项，先 resolve-approval 再继续")

    if result == "SKIP":
        if step.get("status") not in ("PENDING", "RUNNING"):
            raise FlowError(f"只有 PENDING/RUNNING 的 step 可以 SKIP，当前 {step.get('status')}")
        if state.get("status") != "RUNNING":
            raise FlowError(f"任务状态为 {state.get('status')}，只有 RUNNING 可以 SKIP step")
    else:
        if step.get("status") != "RUNNING":
            raise FlowError(f"只有 RUNNING 的 step 可以 finish，当前 {step.get('status')}")
        if state.get("status") not in ("RUNNING", "WAITING_APPROVAL"):
            raise FlowError(f"任务状态为 {state.get('status')}，不能 finish step")
    dispatch_id_arg = (getattr(args, "dispatch_id", "") or "").strip()
    expected_dispatch_id = step.get("dispatch_id")
    if dispatch_id_arg and expected_dispatch_id and dispatch_id_arg != expected_dispatch_id:
        raise FlowError(
            f"step {step['id']} 的派发 ID 不匹配：当前 {expected_dispatch_id}，"
            f"收到过期回传 {dispatch_id_arg}；拒绝记账"
        )

    artifacts = list(args.artifact or [])
    failure_class = (args.failure_class or "").strip() or None
    now = utcnow()
    retried = False
    step_id = step["id"]

    if result == "PASS":
        step["status"] = "PASS"
        step["last_result"] = "PASS"
        step["summary"] = summary
        step["artifacts"] = artifacts
        step["failure_class"] = None
        step["finished_at"] = now
        _refresh_task_status(state)
        if state.get("status") == "DONE":
            state["last_error"] = None
        _finish_history_entry(state, step, "PASS", summary, artifacts, None, now)
    elif result == "SKIP":
        step["status"] = "SKIPPED"
        step["last_result"] = "SKIP"
        step["summary"] = summary
        step["artifacts"] = artifacts
        step["failure_class"] = None
        step["finished_at"] = now
        _refresh_task_status(state)
        _finish_history_entry(state, step, "SKIP", summary, artifacts, None, now)
    elif result == "BLOCKED":
        step["status"] = "BLOCKED"
        step["last_result"] = "BLOCKED"
        step["summary"] = summary
        step["artifacts"] = artifacts
        step["failure_class"] = failure_class
        step["finished_at"] = now
        _set_status(state, "BLOCKED")
        state["last_error"] = f"step {step_id} blocked: {summary}"
        _finish_history_entry(state, step, "BLOCKED", summary, artifacts, failure_class, now)
    else:  # FAIL
        step["last_result"] = "FAIL"
        step["summary"] = summary
        step["artifacts"] = artifacts
        step["failure_class"] = failure_class
        step["finished_at"] = now
        retry_count = int(step.get("retry_count") or 0)
        max_retries = int(step.get("max_retries") or 0)
        if retry_count < max_retries:
            step["retry_count"] = retry_count + 1
            step["status"] = "PENDING"
            step["dispatch_id"] = None
            retried = True
            state["last_error"] = f"step {step_id} failed (will retry): {summary}"
            _set_status(state, "RUNNING")
            _finish_history_entry(
                state, step, "FAIL", summary, artifacts, failure_class, now
            )
        else:
            step["status"] = "BLOCKED"
            _set_status(state, "BLOCKED")
            state["last_error"] = f"step {step_id} failed and exhausted retries: {summary}"
            _finish_history_entry(
                state, step, "FAIL", summary, artifacts, failure_class, now
            )

    save_state(args.task_dir, state)
    ready_ids = [s["id"] for s in _ready_steps(state)]
    payload = {
        "task_id": state.get("task_id"),
        "task_status": state.get("status"),
        "step_id": step["id"],
        "step_status": step["status"],
        "attempt": step.get("attempt"),
        "retry_count": step.get("retry_count"),
        "max_retries": step.get("max_retries"),
        "retried": retried,
        "done": state.get("status") == "DONE",
        "next_ready": ready_ids,
        "last_error": state.get("last_error"),
    }
    _emit(
        payload,
        args.json,
        [
            f"finished step {step['id']}: result={result} step_status={step['status']} "
            f"task_status={state['status']} attempt={step.get('attempt')} "
            f"retry_count={step.get('retry_count')}/{step.get('max_retries')}",
            f"next ready: {', '.join(ready_ids) or '(none)'}",
        ],
    )
    return 0


def cmd_block(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    reason = (args.reason or "").strip()
    if not reason:
        raise FlowError("--reason 不能为空")
    now = utcnow()
    if args.step:
        step = _get_step(state, args.step)
        if step.get("status") == "RUNNING":
            step["status"] = "BLOCKED"
            step["last_result"] = "BLOCKED"
            step["summary"] = reason
            step["finished_at"] = now
            _finish_history_entry(state, step, "BLOCKED", reason, [], None, now)
    _set_status(state, "BLOCKED")
    state["last_error"] = reason
    save_state(args.task_dir, state)
    _emit(
        {
            "task_id": state.get("task_id"),
            "task_status": state.get("status"),
            "last_error": state.get("last_error"),
        },
        args.json,
        [f"task {state.get('task_id')} blocked: {reason}"],
    )
    return 0


def cmd_request_approval(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    reason = (args.reason or "").strip()
    if not reason:
        raise FlowError("--reason 不能为空")
    if args.step:
        _get_step(state, args.step)
    approval = state.get("approval") or {}
    if approval.get("pending"):
        raise FlowError("已有待审批事项，不能重复 request-approval")
    if state.get("status") != "RUNNING":
        raise FlowError(
            f"只有 RUNNING 任务可以 request-approval，当前状态为 {state.get('status')}"
        )
    now = utcnow()
    state["approval"] = {
        "pending": True,
        "step": args.step,
        "reason": reason,
        "requested_at": now,
        "resolved_at": None,
        "decision": None,
        "note": None,
    }
    _set_status(state, "WAITING_APPROVAL")
    state["last_error"] = reason
    save_state(args.task_dir, state)
    _emit(
        {
            "task_id": state.get("task_id"),
            "task_status": state.get("status"),
            "approval": state["approval"],
        },
        args.json,
        [f"approval requested for {state.get('task_id')}: {reason}"],
    )
    return 0


def cmd_resolve_approval(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    approval = state.get("approval") or {}
    if not approval.get("pending"):
        raise FlowError("当前没有待审批事项")
    now = utcnow()
    approval["pending"] = False
    approval["resolved_at"] = now
    approval["decision"] = args.decision
    approval["note"] = (args.note or "").strip() or None
    state["approval"] = approval
    if args.decision == "approved":
        state["last_error"] = None
        if _all_steps_complete(state):
            _set_status(state, "DONE")
        else:
            _set_status(state, "RUNNING")
    else:
        _set_status(state, "BLOCKED")
        state["last_error"] = (
            f"approval rejected: {approval.get('reason')}"
            + (f" ({approval['note']})" if approval.get("note") else "")
        )
        step_id = approval.get("step")
        if step_id:
            step = _step_map(state).get(step_id)
            if step is not None and step.get("status") == "RUNNING":
                step["status"] = "BLOCKED"
                step["last_result"] = "BLOCKED"
                step["summary"] = state["last_error"]
                step["finished_at"] = now
                _finish_history_entry(
                    state, step, "BLOCKED", state["last_error"], [], None, now
                )
    save_state(args.task_dir, state)
    _emit(
        {
            "task_id": state.get("task_id"),
            "task_status": state.get("status"),
            "approval": state["approval"],
        },
        args.json,
        [
            f"approval resolved: decision={args.decision} "
            f"task_status={state['status']}"
        ],
    )
    return 0


def _collect_dependents(steps: Sequence[Dict[str, Any]], root_id: str) -> List[str]:
    result: List[str] = []
    queue = [root_id]
    while queue:
        current = queue.pop(0)
        for step in steps:
            if current in step.get("depends_on", []) and step["id"] not in result:
                result.append(step["id"])
                queue.append(step["id"])
    return result


def cmd_reset(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    step = _get_step(state, args.step)
    if state.get("status") == "INIT":
        raise FlowError("任务尚未有计划，不能 reset step")
    now = utcnow()
    target_ids = [args.step]
    if args.reset_dependents:
        target_ids.extend(_collect_dependents(state.get("steps", []), args.step))
    by_id = _step_map(state)
    for step_id in target_ids:
        item = by_id[step_id]
        item["status"] = "PENDING"
        item["last_result"] = None
        item["summary"] = None
        item["artifacts"] = []
        item["failure_class"] = None
        item["started_at"] = None
        item["finished_at"] = None
        item["dispatch_id"] = None
        if args.reset_retries and step_id == args.step:
            item["retry_count"] = 0
        _append_history(
            state,
            {
                "step_id": step_id,
                "employee": item.get("employee"),
                "attempt": int(item.get("attempt") or 0),
                "result": "RESET",
                "failure_class": None,
                "summary": f"reset by orchestrator ({args.step})",
                "artifacts": [],
                "retry_count": int(item.get("retry_count") or 0),
                "task_status": state.get("status"),
                "recorded_at": now,
            },
        )
    approval = state.get("approval") or {}
    if approval.get("pending"):
        _set_status(state, "WAITING_APPROVAL")
    else:
        _set_status(state, "RUNNING")
        state["last_error"] = None
    save_state(args.task_dir, state)
    _emit(
        {
            "task_id": state.get("task_id"),
            "task_status": state.get("status"),
            "reset_steps": target_ids,
            "root_step": step["id"],
        },
        args.json,
        [
            f"reset steps: {', '.join(target_ids)}; task_status={state['status']}"
        ],
    )
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    ready_ids = (
        [step["id"] for step in _ready_steps(state)]
        if state.get("status") == "RUNNING"
        and not (state.get("approval") or {}).get("pending")
        else []
    )
    payload = {
        "task_id": state.get("task_id"),
        "task_status": state.get("status"),
        "request": state.get("request"),
        "state_version": state.get("state_version", 0),
        "updated_at": state.get("updated_at"),
        "plan_version": state.get("plan_version"),
        "plan_employees": state.get("plan_employees") or {},
        "max_retries": state.get("max_retries"),
        "approval": state.get("approval"),
        "last_error": state.get("last_error"),
        "ready": ready_ids,
        "steps": [
            {
                "id": step.get("id"),
                "title": step.get("title"),
                "employee": step.get("employee"),
                "depends_on": step.get("depends_on", []),
                "status": step.get("status"),
                "attempt": step.get("attempt"),
                "retry_count": step.get("retry_count"),
                "max_retries": step.get("max_retries"),
                "summary": step.get("summary"),
                "artifacts": step.get("artifacts", []),
            }
            for step in state.get("steps", [])
        ],
        "history_count": len(state.get("history") or []),
    }
    lines = [
        f"task: {state.get('task_id')}",
        f"status: {state.get('status')} (plan v{state.get('plan_version')})",
        f"request: {state.get('request')}",
        f"approval.pending: {(state.get('approval') or {}).get('pending')}",
        f"last_error: {state.get('last_error')}",
        f"ready: {', '.join(ready_ids) or '(none)'}",
        "steps:",
    ]
    for step in state.get("steps", []):
        lines.append(
            f"- {step.get('id')} | {step.get('status')} | employee={step.get('employee')} "
            f"| deps={','.join(step.get('depends_on', [])) or '-'} "
            f"| attempt={step.get('attempt')} "
            f"| retries={step.get('retry_count')}/{step.get('max_retries')} "
            f"| {step.get('title', '')}"
        )
    _emit(payload, args.json, lines)
    return 0


def validate_state_data(state: Any) -> List[str]:
    errors: List[str] = []
    if not isinstance(state, dict):
        return ["STATE.json 顶层必须是对象"]
    if state.get("schema_version") != SCHEMA_VERSION:
        errors.append(f"schema_version 应为 {SCHEMA_VERSION}")
    try:
        _validate_id(state.get("task_id"), "task_id")
    except FlowError as exc:
        errors.append(str(exc))
    if state.get("status") not in TASK_STATUSES:
        errors.append(f"非法 task status: {state.get('status')!r}")
    max_retries = state.get("max_retries")
    if not _is_int(max_retries) or max_retries < 0:
        errors.append("max_retries 必须是非负整数")
        max_retries = 3
    steps = state.get("steps")
    if not isinstance(steps, list):
        errors.append("steps 必须是数组")
        steps = []
    if state.get("status") != "INIT" and not steps:
        errors.append("非 INIT 任务必须有至少一个 step")

    required_step_keys = {
        "id",
        "title",
        "employee",
        "depends_on",
        "instructions",
        "inputs",
        "outputs",
        "acceptance",
        "max_retries",
        "status",
        "attempt",
        "retry_count",
        "last_result",
        "summary",
        "artifacts",
        "failure_class",
        "started_at",
        "finished_at",
    }
    seen: set = set()
    for index, step in enumerate(steps):
        where = f"steps[{index}]"
        if not isinstance(step, dict):
            errors.append(f"{where} 必须是对象")
            continue
        missing = sorted(required_step_keys - set(step))
        if missing:
            errors.append(f"{where} 缺少字段: {', '.join(missing)}")
            continue
        try:
            _validate_id(step.get("id"), f"{where}.id")
            _validate_id(step.get("employee"), f"{where}.employee")
        except FlowError as exc:
            errors.append(str(exc))
        if step.get("id") in seen:
            errors.append(f"step id 重复: {step.get('id')}")
        seen.add(step.get("id"))
        if step.get("status") not in STEP_STATUSES:
            errors.append(f"{where}.status 非法: {step.get('status')!r}")
        for key in ("attempt", "retry_count", "max_retries"):
            if not _is_int(step.get(key)) or step.get(key) < 0:
                errors.append(f"{where}.{key} 必须是非负整数")
        if _is_nonempty_str(step.get("id")):
            if not isinstance(step.get("depends_on"), list) or not all(
                isinstance(dep, str) for dep in step.get("depends_on", [])
            ):
                errors.append(f"{where}.depends_on 必须是字符串列表")
            if not isinstance(step.get("artifacts"), list):
                errors.append(f"{where}.artifacts 必须是数组")
            if not isinstance(step.get("inputs"), list) or not isinstance(
                step.get("outputs"), list
            ):
                errors.append(f"{where}.inputs/outputs 必须是数组")
            if not isinstance(step.get("acceptance"), list):
                errors.append(f"{where}.acceptance 必须是数组")
            if step.get("last_result") not in (None, "PASS", "FAIL", "BLOCKED", "SKIP"):
                errors.append(f"{where}.last_result 非法: {step.get('last_result')!r}")
            dispatch_id = step.get("dispatch_id")
            if dispatch_id is not None and not isinstance(dispatch_id, str):
                errors.append(f"{where}.dispatch_id 必须是字符串或 null")

    graph_steps = []
    for step in steps:
        if isinstance(step, dict) and all(
            key in step for key in ("id", "depends_on")
        ):
            graph_steps.append(step)
    if len(graph_steps) == len(steps) and not any(
        "steps[" in error for error in errors
    ):
        try:
            validate_graph(graph_steps)
        except FlowError as exc:
            errors.append(str(exc))

    if "plan_employees" in state and not isinstance(state["plan_employees"], dict):
        errors.append("plan_employees 必须是对象")
    approval = state.get("approval")
    if not isinstance(approval, dict):
        errors.append("approval 必须是对象")
        approval = {}
    if approval.get("pending") and state.get("status") != "WAITING_APPROVAL":
        errors.append("approval.pending=true 时 task status 必须为 WAITING_APPROVAL")
    if state.get("status") == "WAITING_APPROVAL" and not approval.get("pending"):
        errors.append("task status=WAITING_APPROVAL 时 approval.pending 必须为 true")
    if state.get("status") == "DONE":
        if not _all_steps_complete(state):
            errors.append("task status=DONE 要求全部 step 为 PASS 或 SKIPPED")
        if approval.get("pending"):
            errors.append("task status=DONE 时不能有 pending approval")
    return errors


def cmd_validate(args: argparse.Namespace) -> int:
    state = load_state(args.task_dir)
    errors = validate_state_data(state)
    payload = {
        "task_dir": args.task_dir,
        "valid": not errors,
        "errors": errors,
    }
    _emit(
        payload,
        args.json,
        ["VALID" if not errors else "INVALID"] + [f"- {err}" for err in errors],
    )
    return 0 if not errors else 1


def validate_registry_data(data: Any) -> List[str]:
    errors: List[str] = []
    if not isinstance(data, dict):
        return ["注册表顶层必须是对象"]
    if data.get("schema_version") not in (1, 2):
        errors.append("schema_version 应为 1 或 2")
    if "updated_at" not in data:
        errors.append("缺少 updated_at")
    employees = data.get("employees")
    if not isinstance(employees, dict):
        errors.append("employees 必须是对象")
        return errors
    for employee_id, entry in employees.items():
        where = f"employees.{employee_id}"
        try:
            _validate_id(employee_id, where)
        except FlowError as exc:
            errors.append(str(exc))
        if not isinstance(entry, dict):
            errors.append(f"{where} 必须是对象")
            continue
        for key in ("role", "role_file", "link", "status", "created_at", "last_used_at", "last_task_id"):
            if key not in entry:
                errors.append(f"{where} 缺少字段: {key}")
        if "threadId" not in entry and "thread_id" not in entry:
            errors.append(f"{where} 缺少字段: threadId（或兼容字段 thread_id）")
        if not _is_nonempty_str(entry.get("role")):
            errors.append(f"{where}.role 必须是非空字符串")
        if not _is_nonempty_str(entry.get("role_file")):
            errors.append(f"{where}.role_file 必须是非空字符串")
        status = entry.get("status")
        if status not in REGISTRY_STATUSES:
            errors.append(f"{where}.status 非法: {status!r}")
        thread_id = entry.get("threadId", entry.get("thread_id"))
        if status == "active" and not _is_nonempty_str(thread_id):
            errors.append(f"{where} status=active 时 threadId 必须非空")
        if thread_id is not None and not isinstance(thread_id, str):
            errors.append(f"{where}.threadId 必须是字符串或 null")
        if entry.get("link") is not None and not isinstance(entry.get("link"), str):
            errors.append(f"{where}.link 必须是字符串或 null")
        for key in ("created_at", "last_used_at", "last_task_id"):
            value = entry.get(key)
            if value is not None and not isinstance(value, str):
                errors.append(f"{where}.{key} 必须是字符串或 null")
    return errors


def cmd_check_registry(args: argparse.Namespace) -> int:
    data = read_json(Path(args.registry), "员工注册表")
    errors = validate_registry_data(data)
    _emit(
        {"registry": args.registry, "valid": not errors, "errors": errors},
        args.json,
        ["VALID" if not errors else "INVALID"] + [f"- {err}" for err in errors],
    )
    return 0 if not errors else 1


# ---------------------------------------------------------------------------
# Argument parser
# ---------------------------------------------------------------------------


def add_json_flag(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--json", action="store_true", help="输出机器可读 JSON")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="agent_flow.py",
        description=(
            "Agent Flow generic workflow engine: N employees, arbitrary DAG "
            "dependencies decided by the orchestrator, file-driven handoffs."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("init", help="初始化任务目录与 STATE.json")
    p.add_argument("--task-dir", required=True, help="任务目录，如 .agent-flow/<task_id>")
    p.add_argument("--task-id", required=True, help="任务 ID，建议 YYYYMMDD-<slug>")
    p.add_argument("--request", required=True, help="需求摘要")
    p.add_argument("--max-retries", type=int, default=3, help="默认每个 step 的最大重试次数（默认 3）")
    p.add_argument("--plan", help="可选：初始化时直接应用计划 JSON")
    p.add_argument("--force", action="store_true", help="允许覆盖已有 STATE.json")
    add_json_flag(p)
    p.set_defaults(func=cmd_init)

    p = sub.add_parser("plan", help="设置/替换步骤 DAG（由编排器决定员工与依赖）")
    p.add_argument("--task-dir", required=True)
    p.add_argument("--plan", required=True, help="计划 JSON 文件")
    p.add_argument("--replace", action="store_true", help="替换已有计划；未变化的 step 保留进度")
    add_json_flag(p)
    p.set_defaults(func=cmd_plan)

    p = sub.add_parser("ready", help="列出依赖已满足、可以委派的步骤")
    p.add_argument("--task-dir", required=True)
    add_json_flag(p)
    p.set_defaults(func=cmd_ready)

    p = sub.add_parser("start", help="开始一个 ready step")
    p.add_argument("--task-dir", required=True)
    p.add_argument("--step", required=True)
    p.add_argument("--dispatch-id", default="", help="可选：本次派发的唯一 ID，用于绑定回传")
    add_json_flag(p)
    p.set_defaults(func=cmd_start)

    p = sub.add_parser("finish", help="记录 step 结果（PASS/FAIL/BLOCKED/SKIP）")
    p.add_argument("--task-dir", required=True)
    p.add_argument("--step", required=True)
    p.add_argument("--result", required=True, choices=STEP_RESULTS)
    p.add_argument("--summary", required=True)
    p.add_argument("--artifact", action="append", default=[], help="可重复：产物/交接文件路径")
    p.add_argument("--failure-class", help="失败分类（可选，FAIL/BLOCKED 时使用）")
    p.add_argument("--dispatch-id", default="", help="可选：回传对应的派发 ID，过期回传会被拒绝")
    add_json_flag(p)
    p.set_defaults(func=cmd_finish)

    p = sub.add_parser("block", help="将任务（及可选 step）置为 BLOCKED")
    p.add_argument("--task-dir", required=True)
    p.add_argument("--reason", required=True)
    p.add_argument("--step", help="可选：同时阻塞该 RUNNING step")
    add_json_flag(p)
    p.set_defaults(func=cmd_block)

    p = sub.add_parser("request-approval", help="请求人工审批并暂停任务")
    p.add_argument("--task-dir", required=True)
    p.add_argument("--reason", required=True)
    p.add_argument("--step", help="可选：关联 step")
    add_json_flag(p)
    p.set_defaults(func=cmd_request_approval)

    p = sub.add_parser("resolve-approval", help="处理人工审批")
    p.add_argument("--task-dir", required=True)
    p.add_argument("--decision", required=True, choices=("approved", "rejected"))
    p.add_argument("--note", default="")
    add_json_flag(p)
    p.set_defaults(func=cmd_resolve_approval)

    p = sub.add_parser("reset", help="重置 step（可选级联重置下游）后再执行")
    p.add_argument("--task-dir", required=True)
    p.add_argument("--step", required=True)
    p.add_argument("--reset-dependents", action="store_true", help="同时重置所有下游步骤")
    p.add_argument("--reset-retries", action="store_true", help="同时将该 step 的 retry_count 归零")
    add_json_flag(p)
    p.set_defaults(func=cmd_reset)

    p = sub.add_parser("status", help="查看任务状态、步骤与 ready 列表")
    p.add_argument("--task-dir", required=True)
    add_json_flag(p)
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("validate", help="校验 STATE.json 与 DAG 一致性")
    p.add_argument("--task-dir", required=True)
    add_json_flag(p)
    p.set_defaults(func=cmd_validate)

    p = sub.add_parser("check-registry", help="校验员工线程注册表")
    p.add_argument("--registry", default=".agent-flow/employees.json")
    add_json_flag(p)
    p.set_defaults(func=cmd_check_registry)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except FlowError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("ERROR: interrupted", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
