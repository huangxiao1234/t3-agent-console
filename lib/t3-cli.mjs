import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never interpolate agent text into a shell or a .cmd invocation.
function launcher(env) {
  if (env.AGENT_CONSOLE_T3_BIN) return [env.AGENT_CONSOLE_T3_BIN];
  if (process.platform !== "win32") return ["t3"];
  const file = path.join(os.homedir(), ".t3", "bin", "t3.cmd");
  if (fs.existsSync(file)) {
    const match = fs.readFileSync(file, "utf8").match(/^"([^"\r\n]+\.exe)" "([^"\r\n]+[\\/]bin\.mjs)" %\*/im);
    if (match && fs.existsSync(match[1]) && fs.existsSync(match[2].split(/\.asar[\\/]/)[0] + ".asar")) {
      Object.assign(env, { ELECTRON_RUN_AS_NODE: "1", T3CODE_DESKTOP_CLI_LAUNCHER: "1", T3CODE_CLI_PATH: file });
      return match.slice(1);
    }
  }
  return ["t3.exe"];
}

export function createCli(env = process.env, options = {}) {
  const childEnv = { ...env };
  for (const name of Object.keys(childEnv)) {
    if (/^T3(?:_ACP|CODE)?_MCP_/i.test(name)) delete childEnv[name];
  }
  if (typeof options.baseDir === "string" && options.baseDir.trim()) {
    childEnv.T3CODE_HOME = options.baseDir.trim();
  }
  const defaultTimeoutMs = Math.max(1000, Number(options.timeoutMs) || 45000);
  const [exe, ...prefix] = launcher(childEnv);
  return (args, input, callOptions = {}) => new Promise((resolve, reject) => {
    const useJson = callOptions.json !== false;
    const timeout = Math.max(1000, Number(callOptions.timeoutMs) || defaultTimeoutMs);
    const cliArgs = useJson ? [...prefix, ...args, "--json"] : [...prefix, ...args];
    const child = spawn(exe, cliArgs, {
      env: childEnv,
      windowsHide: true,
      shell: false,
      timeout,
    });
    let out = "", err = "";
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    child.stdout.setEncoding("utf8").on("data", (s) => { out += s; });
    child.stderr.setEncoding("utf8").on("data", (s) => { err += s; });
    child.on("error", (e) => done(reject, e));
    child.stdin.on("error", (e) => { if (e.code !== "EPIPE") done(reject, e); });
    if (input !== undefined && input !== null) {
      child.stdin.end(String(input), "utf8");
    } else {
      child.stdin.end();
    }
    child.on("close", (code, signal) => {
      if (code !== 0) {
        const detail = err.trim().slice(0, 600);
        if (detail) return done(reject, new Error(detail));
        if (signal) return done(reject, new Error(`T3 CLI 调用被中断或超时（${signal}）`));
        return done(reject, new Error("T3 CLI 调用失败或超时"));
      }
      if (!useJson) return done(resolve, out.trim());
      try {
        done(resolve, JSON.parse(out));
      } catch {
        done(reject, new Error("T3 CLI 未返回有效 JSON"));
      }
    });
  });
}
