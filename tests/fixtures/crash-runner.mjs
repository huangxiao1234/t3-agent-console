// Simulate a surviving external thread while the console exits without cleanup.
import fs from "node:fs";
import path from "node:path";
import { createEngine } from "../../lib/engine.mjs";
import { createTaskRunner } from "../../lib/runner.mjs";
import { MockBridge } from "../../lib/mock-bridge.mjs";

const [, , workspaceRoot, phase] = process.argv;
class CrashBridge extends MockBridge {
  crash() {
    fs.writeFileSync(path.join(workspaceRoot, "threads.json"), JSON.stringify([...this.threads]));
    process.exit(42);
  }

  async launch(args) {
    const launched = await super.launch(args);
    if (phase === "launch") this.crash();
    return launched;
  }

  async wait() {
    this.crash();
  }
}

const bridge = new CrashBridge();
const runner = createTaskRunner({
  engine: createEngine(),
  getConfig: () => ({ workspaceRoot, mode: "mock" }),
  getBridge: () => bridge,
});
runner.start("crash");
await runner.waitForIdle("crash");
