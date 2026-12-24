import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkWorkspaceWritable } from "../lib/workspace.mjs";
import { createConsoleServer } from "../server.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

test("checkWorkspaceWritable reports writable/unwritable workspace", { skip: isRoot ? "root ignores chmod" : false }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ws-check-"));
  try {
    const ok = checkWorkspaceWritable(path.join(tmp, "ws"));
    assert.equal(ok.ok, true);
    assert.equal(ok.writableWorkspace, true);
    assert.equal(ok.writableAgentFlow, true);

    const readonly = path.join(tmp, "readonly");
    fs.mkdirSync(path.join(readonly, ".agent-flow"), { recursive: true });
    fs.chmodSync(readonly, 0o555);
    try {
      const bad = checkWorkspaceWritable(readonly);
      assert.equal(bad.ok, false);
      assert.equal(bad.writableAgentFlow, false);
      assert.ok(bad.error);
    } finally {
      fs.chmodSync(readonly, 0o755);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("server health exposes writability and createTask rejects unwritable workspace with 503", { skip: isRoot ? "root ignores chmod" : false }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ws-preflight-srv-"));
  const readonly = path.join(tmp, "readonly");
  fs.mkdirSync(path.join(readonly, ".agent-flow"), { recursive: true });
  fs.chmodSync(readonly, 0o555);
  const dataDir = path.join(tmp, "data");
  const env = {
    ...process.env,
    T3_ACP_MCP_ENDPOINT: "",
    T3_ACP_MCP_AUTHORIZATION: "",
    T3_MCP_TOKEN: "",
    AGENT_FLOW_WORKSPACE: readonly,
    AGENT_CONSOLE_MODE: "mock",
  };
  const app = createConsoleServer({ dataDir, env, mockDelayMs: 5 });
  let address;
  try {
    address = await app.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${address.port}`;
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.workspaceWritable, false);
    assert.match(health.workspaceWriteError || "", /EACCES|EPERM/);

    const res = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        taskId: "20260101-unwritable",
        request: "test",
        plan: {
          employees: { a: { name: "A", role_file: ".agents/roles/analyst.md" } },
          steps: [{ id: "s1", employee: "a", depends_on: [], outputs: [] }],
        },
      }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.match(body.error, /工作区不可写/);
  } finally {
    if (address) await app.close();
    fs.chmodSync(readonly, 0o755);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
