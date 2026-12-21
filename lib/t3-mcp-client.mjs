/**
 * Minimal MCP (Model Context Protocol) streamable-HTTP client for T3 Code.
 * Uses JSON-RPC 2.0 over HTTP POST with session id + optional SSE responses.
 */
export class T3McpClient {
  constructor(options) {
    if (!options?.endpoint) throw new Error("T3McpClient 需要 endpoint");
    this.endpoint = options.endpoint;
    this.authorization = options.authorization || "";
    this.fetchImpl = options.fetchImpl || fetch;
    this.protocolVersion = "2025-06-18";
    this.sessionId = null;
    this.initialized = false;
    this.nextId = 1;
    this.timeoutMs = options.timeoutMs || 60000;
  }

  _headers(extra = {}) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...extra,
    };
    if (this.authorization) headers.Authorization = this.authorization;
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    return headers;
  }

  async _fetch(payload, timeoutMs = this.timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: this._headers(),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if (error.name === "AbortError") {
        throw new Error(`T3 Code MCP 请求超时（${timeoutMs}ms）`);
      }
      throw new Error(`无法连接 T3 Code MCP（${this.endpoint}）: ${error.message}`);
    }
    clearTimeout(timer);

    const sid = response.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const text = await response.text();
    if (!response.ok) {
      const err = new Error(
        `T3 Code MCP HTTP ${response.status}: ${text.slice(0, 300) || response.statusText}`,
      );
      err.statusCode = response.status;
      throw err;
    }
    const contentType = response.headers.get("content-type") || "";
    if (!text.trim()) return null;
    if (contentType.includes("text/event-stream") || /^data:/m.test(text)) {
      const messages = [];
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          messages.push(JSON.parse(data));
        } catch {
          // ignore non-JSON SSE data
        }
      }
      if (payload.id !== undefined) {
        const matched = messages.find((m) => m && m.id === payload.id);
        if (matched) return matched;
      }
      return messages[messages.length - 1] || null;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`T3 Code MCP 返回非 JSON 响应: ${text.slice(0, 200)}`);
    }
  }

  async initialize(force = false) {
    if (this.initialized && !force) return;
    this.sessionId = null;
    const res = await this._fetch(
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: this.protocolVersion,
          capabilities: {},
          clientInfo: { name: "t3-agent-console", version: "1.0.0" },
        },
      },
      20000,
    );
    if (!res || res.error) {
      throw new Error(`T3 Code MCP initialize 失败: ${res?.error?.message || "无响应"}`);
    }
    if (res.result?.protocolVersion) this.protocolVersion = res.result.protocolVersion;
    await this._fetch(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      10000,
    );
    this.initialized = true;
  }

  async request(method, params = {}, options = {}) {
    await this.initialize();
    const payload = { jsonrpc: "2.0", id: this.nextId++, method, params };
    let res;
    try {
      res = await this._fetch(payload, options.timeoutMs || this.timeoutMs);
    } catch (error) {
      const sessionIssue =
        error.statusCode === 400 ||
        error.statusCode === 404 ||
        /session/i.test(error.message || "");
      if (sessionIssue && !options._retried) {
        this.initialized = false;
        await this.initialize(true);
        return this.request(method, params, { ...options, _retried: true });
      }
      throw error;
    }
    if (res && res.error) {
      const err = new Error(
        `${method} 失败: ${res.error.message || JSON.stringify(res.error)}`,
      );
      err.rpcCode = res.error.code;
      throw err;
    }
    return res?.result;
  }

  async callTool(name, args = {}, options = {}) {
    const result = await this.request(
      "tools/call",
      { name, arguments: args },
      options,
    );
    if (!result) throw new Error(`T3 Code 工具 ${name} 没有返回结果`);
    const textParts = Array.isArray(result.content)
      ? result.content.filter((c) => c && c.type === "text").map((c) => c.text)
      : [];
    const text = textParts.join("\n").trim();
    if (result.isError) {
      throw new Error(`T3 Code 工具 ${name} 返回错误: ${text || JSON.stringify(result)}`);
    }
    if (result.structuredContent !== undefined && !text) {
      return result.structuredContent;
    }
    if (text) {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    return result;
  }

  async close() {
    if (!this.sessionId) return;
    try {
      await this.fetchImpl(this.endpoint, {
        method: "DELETE",
        headers: this._headers(),
      });
    } catch {
      // ignore
    }
    this.sessionId = null;
    this.initialized = false;
  }
}
