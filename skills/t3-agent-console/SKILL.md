---
name: t3-agent-console
description: >-
  Orchestrate persistent, independent T3 Code employee threads with deterministic
  DAG scheduling, per-employee knowledge isolation, automatic thread rotation,
  cost tracking, and non-blocking boss notifications via t3-agent-console.
  Use when the user asks to create a team of AI employees, run a multi-step or
  parallel DAG workflow, reuse/bind/rotate/retire employee threads, inspect
  employee token/prompt stats, or enforce scoped/isolated knowledge sharing.
---

# T3 Agent Console Skill

Thin trigger layer for the `t3-agent-console` runtime (pure-Node DAG engine,
file locks, `run_id` reply isolation, knowledge boundaries, cost ledger).

## 1. Locate Runtime & Choose Workspace

- **Console repo (`CONSOLE_ROOT`)**: the directory containing `server.mjs`,
  `scripts/dispatch.mjs`, `scripts/employee.mjs`, and `scripts/preflight.mjs`
  (or `$AGENT_CONSOLE_ROOT`).
- **Workspace (`AGENT_FLOW_WORKSPACE`)**: physical isolation boundary for
  `.agent-flow/`, `.agents/roles/`, `.agents/employees/`, and `knowledge/`.
  - **Shared employee pool** (recommended across repos): point
    `AGENT_FLOW_WORKSPACE` to one central directory (e.g. `my-company`).
  - **Isolated team per repo**: point `AGENT_FLOW_WORKSPACE` to that repo root.
  - To run two isolated teams simultaneously, start two `server.mjs` processes
    with distinct `PORT`, `AGENT_CONSOLE_DATA`, and `AGENT_FLOW_WORKSPACE`.

## 2. Ensure Console Server Is Running

Check health first:

```bash
curl -fsS http://127.0.0.1:${PORT:-4173}/api/health
```

If not running, start it in the background with defaults (`cli` transport, no
MCP token or `host-watch` required):

```bash
AGENT_FLOW_WORKSPACE="<workspace>" \
AGENT_CONSOLE_MODE=t3 \
AGENT_CONSOLE_T3_TRANSPORT=cli \
# Optional: notify the boss thread on DONE / WAITING_APPROVAL / BLOCKED
AGENT_CONSOLE_BOSS_THREAD_ID="<boss-thread-id>" \
# Optional: set when target project has no default model
# AGENT_CONSOLE_T3_PROVIDER="<provider>" AGENT_CONSOLE_T3_MODEL="<model>" \
node "<CONSOLE_ROOT>/server.mjs"
```

Use `AGENT_CONSOLE_MODE=mock` when the user asks to simulate/demo without
calling real models.

## 3. Core Commands

Run from any repository (pass `--workspace` or `--url` explicitly):

- **Bootstrap roles/templates/registry** (first time only):
  `curl -X POST http://127.0.0.1:${PORT:-4173}/api/workspace/bootstrap`
- **Read-only preflight & injection preview**:
  `node "<CONSOLE_ROOT>/scripts/preflight.mjs" --workspace "<workspace>" --plan plan.json --request "<goal>" --json`
- **Non-blocking dispatch (submit and return immediately)**:
  `node "<CONSOLE_ROOT>/scripts/dispatch.mjs" submit --url http://127.0.0.1:${PORT:-4173} --plan plan.json --request "<goal>" --json`
- **Check task status / handle approval**:
  `node "<CONSOLE_ROOT>/scripts/dispatch.mjs" status --task <taskId> --json`
  `node "<CONSOLE_ROOT>/scripts/dispatch.mjs" approve --task <taskId> --decision approved|rejected --note "<note>"`
- **Manage long-lived employees**:
  `node "<CONSOLE_ROOT>/scripts/employee.mjs" list --workspace "<workspace>"`
  `node "<CONSOLE_ROOT>/scripts/employee.mjs" bind --workspace "<workspace>" --id <emp> --thread <threadId> [--environment <envId>] [--role "<name>"] [--role-file .agents/roles/<file>.md] [--knowledge-mode auto|none|shared|scoped] [--knowledge-dirs d1,d2] [--force]`
  `node "<CONSOLE_ROOT>/scripts/employee.mjs" rotate --workspace "<workspace>" --id <emp>`
  `node "<CONSOLE_ROOT>/scripts/employee.mjs" retire --workspace "<workspace>" --id <emp>`
  `node "<CONSOLE_ROOT>/scripts/employee.mjs" stats --workspace "<workspace>" --json`

## 4. Plan Schema Highlights

Keep steps clean, deterministic, and low-token:

- `employees.<id>`: `{ name, role_file, knowledge_mode?, knowledge_dirs?, environmentId? }`
- `steps[]`: `{ id, title, employee, depends_on, instructions, inputs, outputs, acceptance, max_retries, role_file?, context_policy?, output_policy?, knowledge_mode?, knowledge_dirs? }`
- **Knowledge isolation** (`step` > `employees.json` > `plan.employees` > `auto`):
  - `none`: inject zero shared knowledge.
  - `scoped`: search only `knowledge_dirs` (empty list fails closed).
  - `shared` / `auto`: search `knowledge/*`.
- **Swap specialists cleanly**: reuse existing verifier employees and override
  only the changing step's `role_file` (does not mutate the registry).
- **Token discipline**:
  - Keep `outputs` as workspace-relative paths; prefer `output_policy: "strict"` for important deliverables.
  - Put heavy logs/files on disk and pass paths, never full dumps.
  - Use temporary subagents (`delegate_task`) for noisy one-off searches so
    long-lived employee threads stay lean; `rotateAfterRuns` (default `20`)
    automatically archives old threads and starts fresh successors.
- **Remote employees**: `environmentId` routes via `mcp` transport (linked T3
  environments); localhost `cli` transport refuses remote `environmentId`
  instead of silently dispatching to the wrong machine.

## 5. Never Do

- Never modify `t3-agent-console` tracked files to store project roles, plans,
  knowledge, or runtime outputs.
- Never silently overwrite an active employee binding without user intent.
- Never poll a submitted task in a tight loop when `AGENT_CONSOLE_BOSS_THREAD_ID`
  is configured; return immediately after `dispatch.mjs submit`.
