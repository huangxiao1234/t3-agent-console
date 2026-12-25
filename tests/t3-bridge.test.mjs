import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { T3Bridge, parseProtocol, buildStepPrompt } from "../lib/t3-bridge.mjs";
import { MockBridge } from "../lib/mock-bridge.mjs";
import { createConfigStore } from "../lib/config.mjs";

const TEST_TOKEN = "Bearer test-secret-token";

function startFakeMcpServer() {
  const calls = [];
  let sessionId = null;
  const server = http.createServer((req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const auth = req.headers.authorization;
      if (auth !== TEST_TOKEN) {
        res.writeHead(401, { "Content-Type": "application/json" }).end(
          JSON.stringify({ error: "unauthorized" }),
        );
        return;
      }
      const payload = JSON.parse(raw);
      if (payload.method === "initialize") {
        sessionId = "fake-session-1";
        res.writeHead(200, {
          "Content-Type": "application/json",
          "mcp-session-id": sessionId,
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "T3 Code", version: "0.1.17-test" },
            },
          }),
        );
        return;
      }
      if (payload.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (payload.method === "tools/call") {
        if (req.headers["mcp-session-id"] !== sessionId) {
          res.writeHead(400, { "Content-Type": "application/json" }).end(
            JSON.stringify({ error: "missing session" }),
          );
          return;
        }
        const { name, arguments: args } = payload.params;
        calls.push({ name, args });
        let resultObj;
        if (name === "t3_environment_read") {
          resultObj = { environmentId: "env-1", serverVersion: "0.1.17-test", label: "Test Mac" };
        } else if (name === "t3_thread_list") {
          resultObj = {
            currentThreadId: "parent-1",
            projectId: "proj-1",
            threads: [{ threadId: "parent-1", title: "Parent Thread" }],
          };
        } else if (name === "t3_thread_launch") {
          resultObj = {
            threadId: "mcp:child-1",
            link: "[员工-Tester](t3-thread://v2/env-1/mcp:child-1)",
            status: "starting",
          };
        } else if (name === "t3_thread_send") {
          resultObj = { threadId: args.threadId, status: "starting", taskId: "task-1" };
        } else if (name === "t3_thread_wait") {
          resultObj = { threadId: args.threadId, status: "completed", timedOut: false };
        } else if (name === "t3_thread_read") {
          resultObj = {
            items: [
              { type: "user_message", position: 1, text: "do work" },
              {
                type: "assistant_message",
                position: 2,
                text: "STATUS: PASS\nARTIFACT: .agent-flow/t/demo.md\nSUMMARY: 完成，验证通过\nNEXT_ACTION: 进入 review",
              },
            ],
          };
        } else if (name === "fail_tool") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: payload.id,
              result: { isError: true, content: [{ type: "text", text: "boom from tool" }] },
            }),
          );
          return;
        } else {
          resultObj = { ok: true };
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload.id,
            result: { content: [{ type: "text", text: JSON.stringify(resultObj) }] },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          error: { code: -32601, message: "method not found" },
        }),
      );
    });
  });
  return { server, calls };
}

test("parseProtocol parses strict 4-line protocol with tolerant formatting", () => {
  const ok = parseProtocol(
    "STATUS: PASS\nARTIFACT: .agent-flow/t/out.md\nSUMMARY: 完成了核心改动\nNEXT_ACTION: 继续 review",
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.status, "PASS");
  assert.equal(ok.artifact, ".agent-flow/t/out.md");
  assert.equal(ok.summary, "完成了核心改动");
  assert.equal(ok.nextAction, "继续 review");

  const fenced = parseProtocol(
    "```text\n- STATUS: FAIL\n- ARTIFACT: handoff.md\n- SUMMARY: 测试失败：2 条断言未通过\n- NEXT_ACTION: 回退 CODE 修复\n```",
  );
  assert.equal(fenced.ok, true);
  assert.equal(fenced.status, "FAIL");
  assert.equal(fenced.summary, "测试失败：2 条断言未通过");

  const blocked = parseProtocol("STATUS：BLOCKED\nARTIFACT: NONE\nSUMMARY：需要审批\nNEXT_ACTION：等待用户");
  assert.equal(blocked.ok, true);
  assert.equal(blocked.status, "BLOCKED");
  assert.equal(blocked.artifact, "NONE");

  const invalid = parseProtocol("Done! I changed the files.");
  assert.equal(invalid.ok, false);
  assert.equal(parseProtocol("STATUS: PASS\nARTIFACT: x").ok, false, "summary is required");
});

test("buildStepPrompt includes role, task, outputs, acceptance and retry context", () => {
  const prompt = buildStepPrompt({
    taskId: "20260101-demo",
    workspaceRoot: "/tmp/workspace",
    state: { request: "实现功能 X" },
    step: {
      id: "backend",
      title: "实现后端",
      instructions: "按契约实现接口",
      inputs: ["analysis.md"],
      outputs: [".agent-flow/20260101-demo/handoffs/backend.md"],
      acceptance: ["测试通过"],
      last_result: "FAIL",
      summary: "单测失败",
      retry_count: 1,
      max_retries: 2,
    },
    employeeId: "backend-dev",
    employeeName: "后端工程师",
    roleFile: ".agents/roles/backend-dev.md",
  });
  assert.match(prompt, /员工 backend-dev（后端工程师）/);
  assert.match(prompt, /\.agents\/roles\/backend-dev\.md/);
  assert.match(prompt, /20260101-demo/);
  assert.match(prompt, /step_id: backend/);
  assert.match(prompt, /单测失败/);
  assert.match(prompt, /STATUS: PASS \| FAIL \| BLOCKED/);
  assert.match(prompt, /总长度 ≤200 字/);
  assert.match(prompt, /证据与结论纪律/);
  assert.match(prompt, /否定性\/不可测结论/);
  assert.match(prompt, /单一失败\/权限或沙箱拒绝/);
});

test("T3Bridge speaks MCP: testConnection, launch, send, wait, read + protocol", async () => {
  const fake = startFakeMcpServer();
  await new Promise((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  const { port } = fake.server.address();
  const bridge = new T3Bridge({
    endpoint: `http://127.0.0.1:${port}/mcp`,
    authorization: TEST_TOKEN,
  });
  try {
    const info = await bridge.testConnection();
    assert.equal(info.ok, true);
    assert.equal(info.environmentId, "env-1");
    assert.equal(info.currentThreadId, "parent-1");
    assert.equal(info.projectId, "proj-1");
    assert.equal(info.serverVersion, "0.1.17-test");

    const launched = await bridge.launch({
      title: "员工-tester（测试工程师）",
      message: "你是员工 tester",
    });
    assert.equal(launched.threadId, "mcp:child-1");
    assert.match(launched.link, /t3-thread:\/\//);

    await bridge.send({ threadId: "mcp:child-1", message: "执行步骤", freshContext: true });
    const waitRes = await bridge.wait({ threadId: "mcp:child-1", timeoutMs: 5000 });
    assert.equal(waitRes.status, "completed");
    const readRes = await bridge.read({ threadId: "mcp:child-1" });
    assert.equal(readRes.protocol.ok, true);
    assert.equal(readRes.protocol.status, "PASS");
    assert.equal(readRes.protocol.summary, "完成，验证通过");

    const launchCall = fake.calls.find((c) => c.name === "t3_thread_launch");
    assert.equal(launchCall.args.projectId, "proj-1");
    assert.equal(launchCall.args.environmentId, "env-1");
    assert.equal(launchCall.args.delegatedFrom.threadId, "parent-1");
    assert.equal(launchCall.args.delegatedFrom.title, "Parent Thread");

    const sendCall = fake.calls.find((c) => c.name === "t3_thread_send");
    assert.equal(sendCall.args.threadId, "mcp:child-1");
    assert.equal(sendCall.args.mode, "auto");
    assert.equal(sendCall.args.freshContext, true);

    // isError tool results become thrown errors
    await assert.rejects(() => bridge.client.callTool("fail_tool", {}), /boom from tool/);
  } finally {
    await bridge.client.close();
    await new Promise((resolve) => fake.server.close(resolve));
  }
});

test("T3Bridge surfaces authentication errors clearly", async () => {
  const fake = startFakeMcpServer();
  await new Promise((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
  const { port } = fake.server.address();
  const bridge = new T3Bridge({
    endpoint: `http://127.0.0.1:${port}/mcp`,
    authorization: "Bearer wrong-token",
  });
  try {
    await assert.rejects(() => bridge.testConnection(), /HTTP 401/);
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});

test("MockBridge simulates reusable threads and PASS protocol", async () => {
  const bridge = new MockBridge({ delayMs: 5 });
  const info = await bridge.testConnection();
  assert.equal(info.ok, true);
  const launched = await bridge.launch({
    title: "员工-implementer",
    message: "- step_id: implement\n- 期望输出（必须真实写入）: .agent-flow/t/out.md",
  });
  await bridge.send({ threadId: launched.threadId, message: "continue", freshContext: false });
  const wait = await bridge.wait({ threadId: launched.threadId, timeoutMs: 1000 });
  assert.equal(wait.status, "completed");
  const read = await bridge.read({ threadId: launched.threadId });
  assert.equal(read.protocol.ok, true);
  assert.equal(read.protocol.status, "PASS");
  assert.equal(read.protocol.artifact, ".agent-flow/t/out.md");
});

test("config store: env fallback, config override, token never exposed, clear token", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3-console-config-"));
  const env = {
    T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9999/mcp",
    T3_ACP_MCP_AUTHORIZATION: "Bearer env-token-123",
    AGENT_FLOW_WORKSPACE: path.join(tmp, "ws"),
    AGENT_CONSOLE_MODE: "mock",
    AGENT_CONSOLE_T3_TRANSPORT: "mcp",
  };
  const store = createConfigStore({ dataDir: path.join(tmp, "data"), env });
  try {
    const initial = store.load();
    assert.equal(initial.mode, "mock");
    assert.equal(initial.workspaceRoot, path.join(tmp, "ws"));
    const conn1 = store.effectiveConnection(initial);
    assert.equal(conn1.endpoint, "http://127.0.0.1:9999/mcp");
    assert.equal(conn1.authorization, "Bearer env-token-123");
    assert.equal(conn1.source, "env:T3_ACP_MCP_AUTHORIZATION");
    assert.equal(conn1.configured, true);
    const view1 = store.publicView(initial);
    assert.equal(JSON.stringify(view1).includes("env-token-123"), false);
    assert.equal(view1.t3.configured, true);

    const saved = store.save({
      mode: "t3",
      t3Endpoint: "http://127.0.0.1:7777/mcp",
      t3Token: "config-token-456",
      workspaceRoot: path.join(tmp, "ws2"),
      waitTimeoutMs: 12345,
    });
    assert.equal(saved.mode, "t3");
    assert.equal(saved.t3Token, "config-token-456");
    const conn2 = store.effectiveConnection(store.load());
    assert.equal(conn2.endpoint, "http://127.0.0.1:7777/mcp");
    assert.equal(conn2.authorization, "Bearer config-token-456");
    assert.equal(conn2.source, "config");
    const view2 = store.publicView(store.load());
    assert.equal(JSON.stringify(view2).includes("config-token-456"), false);
    assert.equal(view2.t3.tokenSource, "config");
    assert.equal(view2.t3.endpointSource, "config");
    assert.equal(view2.waitTimeoutMs, 12345);
    // config file is private to the user on POSIX. Windows does not honor
    // chmod bits; its actual access control is governed by NTFS ACLs instead.
    if (process.platform !== "win32") {
      const stat = fs.statSync(store.configFile);
      assert.equal(stat.mode & 0o777, 0o600);
    }

    // Empty token does not overwrite existing token.
    store.save({ projectId: "proj-9", t3Token: "" });
    assert.equal(store.load().t3Token, "config-token-456");
    assert.equal(store.load().projectId, "proj-9");

    // clearT3Token falls back to env token.
    store.save({ clearT3Token: true });
    const conn3 = store.effectiveConnection(store.load());
    assert.equal(conn3.authorization, "Bearer env-token-123");
    assert.equal(conn3.source, "env:T3_ACP_MCP_AUTHORIZATION");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
