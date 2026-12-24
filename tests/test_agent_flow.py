#!/usr/bin/env python3
"""Unit/integration tests for the generic Agent Flow CLI (stdlib unittest)."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "engine" / "agent_flow.py"


def run_cli(*args, cwd=None):
    return subprocess.run(
        [sys.executable, str(SCRIPT), *[str(a) for a in args]],
        cwd=str(cwd or ROOT),
        capture_output=True,
        text=True,
    )


def write_json(path: Path, data) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


class AgentFlowCliTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.task_dir = self.tmp / "task"
        self.task_id = "20260101-demo"

    def tearDown(self):
        self._tmp.cleanup()

    def init_task(self, plan, *extra):
        plan_path = write_json(self.tmp / "plan.json", plan)
        proc = run_cli(
            "init",
            "--task-dir",
            self.task_dir,
            "--task-id",
            self.task_id,
            "--request",
            "test request",
            "--plan",
            plan_path,
            "--json",
            *extra,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def cli_json(self, *args):
        proc = run_cli(*args, "--json")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def state(self):
        return json.loads((self.task_dir / "STATE.json").read_text(encoding="utf-8"))

    def plan_employees(self):
        return {
            "analyst": {"name": "Analyst", "role_file": ".agents/analyst.md"},
            "backend": {"name": "Backend", "role_file": ".agents/backend.md"},
            "frontend": {"name": "Frontend", "role_file": ".agents/frontend.md"},
            "reviewer": {"name": "Reviewer", "role_file": ".agents/reviewer.md"},
        }

    def test_n_employee_fanout_fanin_dag(self):
        plan = {
            "description": "4 employees fan-out/fan-in",
            "employees": self.plan_employees(),
            "steps": [
                {"id": "analysis", "employee": "analyst", "depends_on": [], "outputs": ["analysis.md"]},
                {"id": "backend", "employee": "backend", "depends_on": ["analysis"], "max_retries": 1},
                {"id": "frontend", "employee": "frontend", "depends_on": ["analysis"]},
                {"id": "review", "employee": "reviewer", "depends_on": ["backend", "frontend"]},
            ],
        }
        out = self.init_task(plan)
        self.assertEqual(out["task_status"], "RUNNING")
        self.assertEqual(out["steps"], ["analysis", "backend", "frontend", "review"])

        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual([s["id"] for s in ready["ready"]], ["analysis"])
        self.assertEqual(self.state()["plan_employees"].keys(), self.plan_employees().keys())

        self.cli_json("start", "--task-dir", self.task_dir, "--step", "analysis")
        self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "analysis",
            "--result", "PASS", "--summary", "done", "--artifact", "analysis.md",
        )

        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual({s["id"] for s in ready["ready"]}, {"backend", "frontend"})

        self.cli_json("start", "--task-dir", self.task_dir, "--step", "backend")
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "frontend")

        failed = self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "backend",
            "--result", "FAIL", "--summary", "contract mismatch",
            "--failure-class", "CONTRACT_MISMATCH",
        )
        self.assertTrue(failed["retried"])
        self.assertEqual(failed["step_status"], "PENDING")
        self.assertEqual(failed["retry_count"], 1)
        self.assertEqual(failed["task_status"], "RUNNING")
        self.assertEqual(failed["next_ready"], ["backend"])

        self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "frontend",
            "--result", "PASS", "--summary", "frontend ok",
        )
        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual([s["id"] for s in ready["ready"]], ["backend"])

        self.cli_json("start", "--task-dir", self.task_dir, "--step", "backend")
        self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "backend",
            "--result", "PASS", "--summary", "fixed",
        )
        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual([s["id"] for s in ready["ready"]], ["review"])

        self.cli_json("start", "--task-dir", self.task_dir, "--step", "review")
        done = self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "review",
            "--result", "PASS", "--summary", "review ok",
            "--artifact", "handoffs/review.md",
        )
        self.assertTrue(done["done"])
        self.assertEqual(done["task_status"], "DONE")

        state = self.state()
        self.assertEqual(state["status"], "DONE")
        self.assertEqual(state["plan_version"], 1)
        self.assertEqual(len(state["history"]), 5)
        self.assertEqual(state["steps"][1]["attempt"], 2)
        self.assertEqual(state["steps"][1]["retry_count"], 1)
        self.assertEqual(state["steps"][3]["artifacts"], ["handoffs/review.md"])

        proc = run_cli("validate", "--task-dir", self.task_dir, "--json")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(json.loads(proc.stdout)["valid"])

    def test_retry_exhaustion_blocks_task_and_dependents_never_ready(self):
        plan = {
            "steps": [
                {"id": "implement", "employee": "dev", "depends_on": [], "max_retries": 1},
                {"id": "verify", "employee": "qa", "depends_on": ["implement"]},
            ]
        }
        self.init_task(plan)
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "implement")
        first = self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "implement",
            "--result", "FAIL", "--summary", "fail 1",
        )
        self.assertTrue(first["retried"])
        self.assertEqual(first["retry_count"], 1)
        self.assertEqual(first["task_status"], "RUNNING")

        self.cli_json("start", "--task-dir", self.task_dir, "--step", "implement")
        second = self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "implement",
            "--result", "FAIL", "--summary", "fail 2",
        )
        self.assertFalse(second["retried"])
        self.assertEqual(second["step_status"], "BLOCKED")
        self.assertEqual(second["task_status"], "BLOCKED")
        self.assertFalse(second["done"])

        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual(ready["ready"], [])
        self.assertEqual(ready["task_status"], "BLOCKED")

        state = self.state()
        self.assertEqual(state["steps"][1]["status"], "PENDING")
        self.assertEqual(len(state["history"]), 2)
        self.assertEqual(state["history"][1]["retry_count"], 1)

        # blocked task cannot start or finish a step
        proc = run_cli("start", "--task-dir", self.task_dir, "--step", "verify")
        self.assertEqual(proc.returncode, 2)
        proc = run_cli("validate", "--task-dir", self.task_dir)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_same_employee_serialized_but_different_employees_can_run_in_parallel(self):
        plan = {
            "steps": [
                {"id": "a", "employee": "dev", "depends_on": []},
                {"id": "b", "employee": "dev", "depends_on": []},
                {"id": "c", "employee": "qa", "depends_on": []},
            ]
        }
        self.init_task(plan)
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "a")
        proc = run_cli("start", "--task-dir", self.task_dir, "--step", "b")
        self.assertEqual(proc.returncode, 2)
        self.assertIn("正在运行", proc.stderr)
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "c")
        self.assertEqual(self.state()["steps"][2]["status"], "RUNNING")

    def test_replace_execution_policy_invalidates_completed_work(self):
        step = {"id": "a", "employee": "dev", "depends_on": [], "instructions": "build"}
        plan = {"employees": {"dev": {"role_file": "dev.md"}}, "steps": [step]}
        self.init_task(plan)
        for field, value in [("role_file", "new.md"), ("output_policy", "strict")]:
            self.cli_json("start", "--task-dir", self.task_dir, "--step", "a")
            self.cli_json("finish", "--task-dir", self.task_dir, "--step", "a",
                          "--result", "PASS", "--summary", "ok")
            step[field] = value
            self.cli_json("plan", "--task-dir", self.task_dir, "--replace",
                          "--plan", write_json(self.tmp / "next.json", plan))
            updated = self.state()["steps"][0]
            self.assertEqual(updated[field], value)
            self.assertEqual(updated["status"], "PENDING")

    def test_plan_replace_preserves_identical_steps_and_resets_changed(self):
        plan_v1 = {
            "employees": {
                "analyst": {"role_file": ".agents/analyst.md"},
                "dev": {"role_file": ".agents/dev.md"},
            },
            "steps": [
                {"id": "a", "employee": "analyst", "depends_on": [], "instructions": "v1"},
                {"id": "b", "employee": "dev", "depends_on": ["a"], "instructions": "v1"},
            ],
        }
        self.init_task(plan_v1)
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "a")
        self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "a",
            "--result", "PASS", "--summary", "a done",
        )
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "b")

        # Cannot replace while a step is RUNNING.
        plan_v2_path = write_json(
            self.tmp / "plan2.json",
            {
                "employees": {
                    "analyst": {"role_file": ".agents/analyst.md"},
                    "dev": {"role_file": ".agents/dev.md"},
                    "qa": {"role_file": ".agents/qa.md"},
                },
                "steps": [
                    {"id": "a", "employee": "analyst", "depends_on": [], "instructions": "v1"},
                    {"id": "b", "employee": "dev", "depends_on": ["a"], "instructions": "v2"},
                    {"id": "c", "employee": "qa", "depends_on": [], "instructions": "new"},
                ],
            },
        )
        proc = run_cli(
            "plan", "--task-dir", self.task_dir, "--plan", plan_v2_path, "--replace"
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("RUNNING", proc.stderr)

        # Finish b, then replace: a unchanged (keep PASS), b changed (reset), c new.
        self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "b",
            "--result", "PASS", "--summary", "b done",
        )
        out = self.cli_json(
            "plan", "--task-dir", self.task_dir, "--plan", plan_v2_path, "--replace"
        )
        self.assertEqual(out["plan_version"], 2)
        state = self.state()
        by_id = {s["id"]: s for s in state["steps"]}
        self.assertEqual(by_id["a"]["status"], "PASS")
        self.assertEqual(by_id["a"]["attempt"], 1)
        self.assertEqual(by_id["b"]["status"], "PENDING")
        self.assertEqual(by_id["b"]["attempt"], 0)
        self.assertEqual(by_id["c"]["status"], "PENDING")
        self.assertEqual(len(state["plan_history"]), 2)
        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual({s["id"] for s in ready["ready"]}, {"b", "c"})

    def test_plan_replace_invalidates_downstream_but_keeps_independent_branch(self):
        employees = self.plan_employees()
        plan_v1 = {
            "employees": employees,
            "steps": [
                {"id": "a", "employee": "analyst", "depends_on": [], "instructions": "v1", "context_policy": "fresh"},
                {"id": "b", "employee": "backend", "depends_on": ["a"]},
                {"id": "c", "employee": "frontend", "depends_on": []},
                {"id": "d", "employee": "reviewer", "depends_on": ["b", "c"]},
            ],
        }
        self.init_task(plan_v1)
        for step_id in ("a", "b", "c", "d"):
            self.cli_json("start", "--task-dir", self.task_dir, "--step", step_id)
            self.cli_json(
                "finish", "--task-dir", self.task_dir, "--step", step_id,
                "--result", "PASS", "--summary", f"{step_id} ok",
            )
        self.assertEqual(self.state()["status"], "DONE")

        plan_v2 = json.loads(json.dumps(plan_v1))
        plan_v2["steps"][0]["context_policy"] = "checkpoint"
        plan_v2_path = write_json(self.tmp / "plan-cascade.json", plan_v2)
        out = self.cli_json(
            "plan", "--task-dir", self.task_dir, "--plan", plan_v2_path, "--replace"
        )
        self.assertEqual(out["task_status"], "RUNNING")
        state = self.state()
        by_id = {s["id"]: s for s in state["steps"]}
        self.assertEqual(by_id["a"]["status"], "PENDING")
        self.assertEqual(by_id["a"]["context_policy"], "checkpoint")
        self.assertEqual(by_id["b"]["status"], "PENDING", "downstream of changed a must reset")
        self.assertEqual(by_id["d"]["status"], "PENDING", "join step downstream of changed a must reset")
        self.assertEqual(by_id["c"]["status"], "PASS", "independent branch must keep progress")
        self.assertEqual(by_id["c"]["attempt"], 1)
        history = state["plan_history"][-1]
        self.assertEqual(history["changed_step_ids"], ["a"])
        self.assertEqual(sorted(history["invalidated_step_ids"]), ["b", "d"])
        self.assertIn("c", history["preserved_step_ids"])
        reset_history = [h["step_id"] for h in state["history"] if h["result"] == "RESET"]
        self.assertEqual(sorted(reset_history), ["a", "b", "d"])
        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual([s["id"] for s in ready["ready"]], ["a"])
        self.assertEqual(run_cli("validate", "--task-dir", self.task_dir).returncode, 0)

    def test_plan_replace_budget_only_change_keeps_progress(self):
        plan_v1 = {
            "employees": self.plan_employees(),
            "steps": [
                {"id": "a", "employee": "analyst", "depends_on": [], "max_retries": 1},
                {"id": "b", "employee": "backend", "depends_on": ["a"], "max_retries": 1},
            ],
        }
        self.init_task(plan_v1)
        for step_id in ("a", "b"):
            self.cli_json("start", "--task-dir", self.task_dir, "--step", step_id)
            self.cli_json(
                "finish", "--task-dir", self.task_dir, "--step", step_id,
                "--result", "PASS", "--summary", f"{step_id} ok",
            )
        self.assertEqual(self.state()["status"], "DONE")
        plan_v2 = json.loads(json.dumps(plan_v1))
        plan_v2["steps"][0]["max_retries"] = 3
        plan_v2_path = write_json(self.tmp / "plan-budget.json", plan_v2)
        out = self.cli_json(
            "plan", "--task-dir", self.task_dir, "--plan", plan_v2_path, "--replace"
        )
        self.assertEqual(out["task_status"], "DONE")
        state = self.state()
        by_id = {s["id"]: s for s in state["steps"]}
        self.assertEqual(by_id["a"]["status"], "PASS")
        self.assertEqual(by_id["a"]["attempt"], 1)
        self.assertEqual(by_id["a"]["max_retries"], 3)
        self.assertEqual(by_id["b"]["status"], "PASS")
        history = state["plan_history"][-1]
        self.assertEqual(history["budget_updated_step_ids"], ["a"])
        self.assertEqual(history["changed_step_ids"], [])
        self.assertEqual(history["invalidated_step_ids"], [])

    def test_finish_rejects_stale_dispatch_id(self):
        plan = {"steps": [{"id": "a", "employee": "dev", "depends_on": []}]}
        self.init_task(plan)
        started = self.cli_json(
            "start", "--task-dir", self.task_dir, "--step", "a", "--dispatch-id", "dispatch-1"
        )
        self.assertEqual(started["dispatch_id"], "dispatch-1")
        stale = run_cli(
            "finish", "--task-dir", self.task_dir, "--step", "a",
            "--result", "PASS", "--summary", "stale reply", "--dispatch-id", "dispatch-old",
        )
        self.assertEqual(stale.returncode, 2)
        self.assertIn("派发 ID 不匹配", stale.stderr)
        state = self.state()
        self.assertEqual(state["steps"][0]["status"], "RUNNING")
        self.assertEqual(state["history"], [])
        done = self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "a",
            "--result", "PASS", "--summary", "fresh reply", "--dispatch-id", "dispatch-1",
        )
        self.assertTrue(done["done"])
        self.assertEqual(self.state()["history"][-1]["dispatch_id"], "dispatch-1")
        self.assertEqual(run_cli("validate", "--task-dir", self.task_dir).returncode, 0)

    def test_plan_validation_rejects_cycles_missing_deps_and_undeclared_employees(self):
        cases = [
            {"steps": [{"id": "a", "employee": "x", "depends_on": ["b"]},
                       {"id": "b", "employee": "y", "depends_on": ["a"]}]},
            {"steps": [{"id": "a", "employee": "x", "depends_on": ["missing"]}]},
            {"steps": [{"id": "a", "employee": "x", "depends_on": ["a"]}]},
            {"employees": {"x": {"role_file": ".agents/x.md"}},
             "steps": [{"id": "a", "employee": "y", "depends_on": []}]},
            {"steps": []},
            {"steps": [{"id": "a", "employee": "x", "unknown_key": 1}]},
            {"unknown_top": 1, "steps": [{"id": "a", "employee": "x"}]},
        ]
        for index, plan in enumerate(cases):
            with self.subTest(index=index, plan=plan):
                task_dir = self.tmp / f"bad-{index}"
                plan_path = write_json(self.tmp / f"bad-{index}.json", plan)
                proc = run_cli(
                    "init", "--task-dir", task_dir, "--task-id", "20260101-bad",
                    "--request", "bad", "--plan", plan_path,
                )
                self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
                self.assertFalse((task_dir / "STATE.json").exists())

    def test_reset_dependents_keeps_downstream_retry_budget(self):
        plan = {
            "steps": [
                {"id": "a", "employee": "dev", "depends_on": []},
                {"id": "b", "employee": "dev", "depends_on": ["a"], "max_retries": 0},
                {"id": "c", "employee": "qa", "depends_on": ["b"], "max_retries": 1},
            ]
        }
        self.init_task(plan)
        for step in ("a", "b"):
            self.cli_json("start", "--task-dir", self.task_dir, "--step", step)
            self.cli_json(
                "finish", "--task-dir", self.task_dir, "--step", step,
                "--result", "PASS", "--summary", f"{step} ok",
            )
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "c")
        fail = self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "c",
            "--result", "FAIL", "--summary", "c failed",
        )
        self.assertTrue(fail["retried"])
        self.assertEqual(fail["retry_count"], 1)

        out = self.cli_json(
            "reset", "--task-dir", self.task_dir, "--step", "a",
            "--reset-dependents", "--reset-retries",
        )
        self.assertEqual(out["reset_steps"], ["a", "b", "c"])
        self.assertEqual(out["task_status"], "RUNNING")
        state = self.state()
        self.assertTrue(all(s["status"] == "PENDING" for s in state["steps"]))
        self.assertEqual(state["steps"][0]["retry_count"], 0)
        self.assertEqual(state["steps"][2]["retry_count"], 1)  # downstream budget kept
        self.assertEqual(
            len([h for h in state["history"] if h["result"] == "RESET"]), 3
        )
        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual([s["id"] for s in ready["ready"]], ["a"])
        self.assertEqual(run_cli("validate", "--task-dir", self.task_dir).returncode, 0)

    def test_approval_approve_and_reject(self):
        plan = {"steps": [{"id": "a", "employee": "dev", "depends_on": []}]}
        self.init_task(plan)
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "a")
        req = self.cli_json(
            "request-approval", "--task-dir", self.task_dir, "--step", "a",
            "--reason", "need prod permission",
        )
        self.assertEqual(req["task_status"], "WAITING_APPROVAL")
        self.assertTrue(req["approval"]["pending"])
        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual(ready["ready"], [])
        # Cannot finish while approval pending.
        proc = run_cli(
            "finish", "--task-dir", self.task_dir, "--step", "a",
            "--result", "PASS", "--summary", "should fail",
        )
        self.assertEqual(proc.returncode, 2)

        approved = self.cli_json(
            "resolve-approval", "--task-dir", self.task_dir,
            "--decision", "approved", "--note", "ok",
        )
        self.assertEqual(approved["task_status"], "RUNNING")
        self.assertFalse(approved["approval"]["pending"])
        self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "a",
            "--result", "PASS", "--summary", "done",
        )
        self.assertEqual(self.state()["status"], "DONE")

        # Reject flow in a fresh task.
        task_dir = self.tmp / "reject-task"
        plan_path = write_json(self.tmp / "reject-plan.json", plan)
        self.assertEqual(
            run_cli(
                "init", "--task-dir", task_dir, "--task-id", "20260101-reject",
                "--request", "reject", "--plan", plan_path,
            ).returncode,
            0,
        )
        self.cli_json("start", "--task-dir", task_dir, "--step", "a")
        self.cli_json(
            "request-approval", "--task-dir", task_dir, "--step", "a",
            "--reason", "need risky op",
        )
        rejected = self.cli_json(
            "resolve-approval", "--task-dir", task_dir,
            "--decision", "rejected", "--note", "no",
        )
        self.assertEqual(rejected["task_status"], "BLOCKED")
        state = json.loads((task_dir / "STATE.json").read_text(encoding="utf-8"))
        self.assertEqual(state["steps"][0]["status"], "BLOCKED")
        self.assertEqual(state["history"][-1]["result"], "BLOCKED")
        proc = run_cli("validate", "--task-dir", task_dir)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_skip_block_and_invalid_finish(self):
        plan = {
            "steps": [
                {"id": "a", "employee": "dev", "depends_on": []},
                {"id": "b", "employee": "qa", "depends_on": ["a"]},
            ]
        }
        self.init_task(plan)
        # finish PENDING step must fail
        proc = run_cli(
            "finish", "--task-dir", self.task_dir, "--step", "a",
            "--result", "PASS", "--summary", "no start",
        )
        self.assertEqual(proc.returncode, 2)
        # SKIP a from PENDING satisfies dependency
        skipped = self.cli_json(
            "finish", "--task-dir", self.task_dir, "--step", "a",
            "--result", "SKIP", "--summary", "not needed",
        )
        self.assertEqual(skipped["step_status"], "SKIPPED")
        ready = self.cli_json("ready", "--task-dir", self.task_dir)
        self.assertEqual([s["id"] for s in ready["ready"]], ["b"])
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "b")
        blocked = self.cli_json(
            "block", "--task-dir", self.task_dir, "--step", "b",
            "--reason", "external dependency down",
        )
        self.assertEqual(blocked["task_status"], "BLOCKED")
        state = self.state()
        self.assertEqual(state["steps"][1]["status"], "BLOCKED")
        self.assertEqual(state["history"][-1]["result"], "BLOCKED")
        self.assertEqual(run_cli("validate", "--task-dir", self.task_dir).returncode, 0)

    def test_context_policy_field(self):
        plan = {
            "steps": [
                {
                    "id": "a",
                    "employee": "dev",
                    "depends_on": [],
                    "context_policy": "checkpoint",
                },
                {"id": "b", "employee": "dev", "depends_on": ["a"]},
            ]
        }
        out = self.init_task(plan)
        self.assertEqual(out["task_status"], "RUNNING")
        state = self.state()
        self.assertEqual(state["steps"][0]["context_policy"], "checkpoint")
        self.assertEqual(state["steps"][1]["context_policy"], "auto")

        bad = {"steps": [{"id": "x", "employee": "dev", "context_policy": "weird"}]}
        plan_path = write_json(self.tmp / "bad-plan.json", bad)
        proc = run_cli(
            "plan", "--task-dir", self.task_dir, "--plan", plan_path, "--replace", "--json"
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("context_policy", proc.stderr)

    def test_role_file_field_override(self):
        plan = {
            "employees": {"dev": {"role_file": ".agents/dev.md"}},
            "steps": [
                {
                    "id": "a",
                    "employee": "dev",
                    "depends_on": [],
                    "role_file": ".agents/roles/step-role.md",
                },
                {"id": "b", "employee": "dev", "depends_on": ["a"]},
            ],
        }
        out = self.init_task(plan)
        self.assertEqual(out["task_status"], "RUNNING")
        state = self.state()
        self.assertEqual(state["steps"][0]["role_file"], ".agents/roles/step-role.md")
        self.assertEqual(state["steps"][1]["role_file"], "")

        bad = {
            "employees": {"dev": {"role_file": ".agents/dev.md"}},
            "steps": [{"id": "x", "employee": "dev", "role_file": 123}],
        }
        plan_path = write_json(self.tmp / "bad-role-plan.json", bad)
        proc = run_cli(
            "plan", "--task-dir", self.task_dir, "--plan", plan_path, "--replace", "--json"
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("role_file", proc.stderr)

    def test_state_version_increments_and_status_reports_it(self):
        plan = {"steps": [{"id": "a", "employee": "dev", "depends_on": []}]}
        self.init_task(plan)
        state = self.state()
        self.assertGreaterEqual(state.get("state_version", 0), 1)
        v1 = state["state_version"]
        self.cli_json("start", "--task-dir", self.task_dir, "--step", "a")
        state = self.state()
        self.assertGreater(state["state_version"], v1)
        status = self.cli_json("status", "--task-dir", self.task_dir)
        self.assertEqual(status["state_version"], state["state_version"])
        self.assertEqual(status["updated_at"], state["updated_at"])

    def test_registry_validation(self):
        template = ROOT / "engine" / "templates" / "EMPLOYEES.json"
        proc = run_cli("check-registry", "--registry", template, "--json")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(json.loads(proc.stdout)["valid"])

        valid = {
            "schema_version": 2,
            "updated_at": "2026-01-01T00:00:00Z",
            "employees": {
                "a": {
                    "role": "A", "role_file": ".agents/a.md", "threadId": "mcp:a",
                    "link": "link", "status": "active",
                    "created_at": "2026-01-01T00:00:00Z",
                    "last_used_at": "2026-01-01T00:00:00Z", "last_task_id": "t",
                },
                # legacy thread_id alias is accepted for reading
                "b": {
                    "role": "B", "role_file": ".agents/b.md", "thread_id": None,
                    "link": None, "status": "uninitialized",
                    "created_at": None, "last_used_at": None, "last_task_id": None,
                },
            },
        }
        path = write_json(self.tmp / "registry-ok.json", valid)
        proc = run_cli("check-registry", "--registry", path, "--json")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

        invalid = json.loads(json.dumps(valid))
        invalid["employees"]["a"]["threadId"] = None  # active requires non-empty id
        path = write_json(self.tmp / "registry-bad.json", invalid)
        proc = run_cli("check-registry", "--registry", path, "--json")
        self.assertEqual(proc.returncode, 1)
        self.assertFalse(json.loads(proc.stdout)["valid"])

        missing = json.loads(json.dumps(valid))
        del missing["employees"]["a"]["link"]
        path = write_json(self.tmp / "registry-bad2.json", missing)
        proc = run_cli("check-registry", "--registry", path, "--json")
        self.assertEqual(proc.returncode, 1)


if __name__ == "__main__":
    unittest.main()
