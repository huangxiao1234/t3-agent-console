import { parseProtocol } from "./t3-bridge.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractPromptField(prompt, label) {
  const line = String(prompt || "")
    .split(/\r?\n/)
    .find((l) => l.startsWith(`- ${label}`));
  if (!line) return "";
  const idx = line.indexOf(":");
  return idx >= 0 ? line.slice(idx + 1).trim() : "";
}

/**
 * Demo bridge: simulates reusable T3 Code employee threads without touching a real
 * T3 Code instance. Useful for exploring the console UI and for automated tests.
 */
export class MockBridge {
  constructor(options = {}) {
    this.mode = "mock";
    this.isMock = true;
    this.delayMs = options.delayMs ?? 350;
    this.threads = new Map();
    this.counter = 0;
  }

  async testConnection() {
    return {
      ok: true,
      mode: "mock",
      environmentId: "mock-environment",
      currentThreadId: "mock-console",
      currentThreadTitle: "T3 Agent Console (Demo)",
      projectId: "mock-project",
      serverVersion: "demo",
      label: "本地模拟演示模式",
    };
  }

  async launch({ title, message }) {
    this.counter += 1;
    const threadId = `mock:${this.counter}`;
    const thread = {
      threadId,
      title: title || `mock-${this.counter}`,
      messages: [{ type: "user_message", position: 1, text: message }],
      pendingReply: true,
      prompt: message,
      taskPrompt: String(message || "").includes("- step_id:") ? message : "",
    };
    this.threads.set(threadId, thread);
    return {
      threadId,
      link: `[${thread.title}](mock://thread/${this.counter})`,
      runId: `mock-run-${this.counter}`,
      status: "starting",
    };
  }

  async send({ threadId, message, freshContext }) {
    let thread = this.threads.get(threadId);
    if (!thread) {
      thread = {
        threadId,
        title: threadId,
        messages: [],
        pendingReply: false,
        prompt: "",
        taskPrompt: "",
      };
      this.threads.set(threadId, thread);
    }
    thread.prompt = message;
    if (String(message || "").includes("- step_id:")) thread.taskPrompt = message;
    thread.freshContext = Boolean(freshContext);
    thread.messages.push({
      type: "user_message",
      position: thread.messages.length + 1,
      text: message,
    });
    thread.pendingReply = true;
    return { threadId, status: "starting", delivery: "started" };
  }

  async wait({ threadId }) {
    await sleep(this.delayMs);
    const thread = this.threads.get(threadId);
    if (thread && thread.pendingReply) {
      thread.pendingReply = false;
      const taskPrompt = thread.taskPrompt || thread.prompt;
      const stepId = extractPromptField(taskPrompt, "step_id") || "step";
      const outputs = extractPromptField(taskPrompt, "期望输出（必须真实写入）");
      const firstOutput =
        outputs && outputs !== "(按角色规范)"
          ? outputs.split(/[；;]/)[0].trim()
          : "NONE";
      const reply = [
        "STATUS: PASS",
        `ARTIFACT: ${firstOutput || "NONE"}`,
        `SUMMARY: 模拟员工完成步骤 ${stepId}（演示模式，未调用真实 T3 线程）`,
        "NEXT_ACTION: 继续下一步",
      ].join("\n");
      thread.messages.push({
        type: "assistant_message",
        position: thread.messages.length + 1,
        text: reply,
        updatedAt: new Date().toISOString(),
      });
    }
    return { threadId, status: "completed", timedOut: false, runId: `mock-run-${threadId}` };
  }

  async read({ threadId }) {
    const thread = this.threads.get(threadId);
    const items = thread ? thread.messages : [];
    const assistant = items.filter((m) => m.type === "assistant_message");
    const text = assistant.length ? assistant[assistant.length - 1].text : "";
    return {
      raw: { items },
      lastAssistantText: text,
      protocol: parseProtocol(text),
    };
  }

  async interrupt({ threadId }) {
    return { threadId, interrupted: true };
  }
}
