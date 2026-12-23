import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withFileLock, lockPathForRegistry, lockPathForTask, lockPathForEmployee } from "../lib/fs-lock.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("withFileLock serializes concurrent holders and releases on error", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-lock-"));
  try {
    const lock = lockPathForRegistry(tmp);
    const order = [];
    const p1 = withFileLock(lock, async () => {
      order.push("a-start");
      await sleep(80);
      order.push("a-end");
    });
    const p2 = withFileLock(lock, async () => {
      order.push("b-start");
      await sleep(10);
      order.push("b-end");
    });
    await Promise.all([p1, p2]);
    assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
    assert.equal(fs.existsSync(lock), false);

    await assert.rejects(
      () =>
        withFileLock(lock, async () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(fs.existsSync(lock), false, "lock must be released after an error");
    const after = await withFileLock(lock, async () => "ok");
    assert.equal(after, "ok");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("withFileLock reclaims stale locks from dead pid or expired remote lock", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-lock-stale-"));
  try {
    const lock = lockPathForEmployee(tmp, "emp1");
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(
      path.join(lock, "owner.json"),
      JSON.stringify({ pid: 9999999, host: os.hostname(), createdAt: new Date().toISOString(), label: "dead" }),
      "utf8",
    );
    const value = await withFileLock(lock, async () => "reclaimed", { timeoutMs: 1000 });
    assert.equal(value, "reclaimed");
    assert.equal(fs.existsSync(lock), false);

    const remoteLock = lockPathForTask(tmp, "t1");
    fs.mkdirSync(remoteLock, { recursive: true });
    fs.writeFileSync(
      path.join(remoteLock, "owner.json"),
      JSON.stringify({ pid: 1, host: "some-other-host", createdAt: "2000-01-01T00:00:00Z", label: "old" }),
      "utf8",
    );
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(remoteLock, old, old);
    const value2 = await withFileLock(remoteLock, async () => "remote-reclaimed", { timeoutMs: 1000 });
    assert.equal(value2, "remote-reclaimed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
