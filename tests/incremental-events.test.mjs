import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendEvent, readEventsIncremental, taskDirOf } from "../lib/workspace.mjs";

test("readEventsIncremental follows byte cursor, handles partial lines and truncation reset", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "events-inc-"));
  try {
    const taskId = "inc-task";
    fs.mkdirSync(taskDirOf(tmp, taskId), { recursive: true });
    appendEvent(tmp, taskId, "info", "e1");
    appendEvent(tmp, taskId, "warn", "e2");
    appendEvent(tmp, taskId, "success", "e3");
    const file = path.join(taskDirOf(tmp, taskId), "console-events.jsonl");

    const first = readEventsIncremental(tmp, taskId, { offset: 0, limit: 2 });
    assert.equal(first.events.length, 2);
    assert.deepEqual(first.events.map((e) => e.message), ["e1", "e2"]);
    assert.equal(first.hasMore, true);
    assert.ok(first.nextOffset > 0);

    const second = readEventsIncremental(tmp, taskId, { offset: first.nextOffset, limit: 10 });
    assert.deepEqual(second.events.map((e) => e.message), ["e3"]);
    assert.equal(second.hasMore, false);
    assert.equal(second.nextOffset, fs.statSync(file).size);

    const empty = readEventsIncremental(tmp, taskId, { offset: second.nextOffset, limit: 10 });
    assert.deepEqual(empty.events, []);

    // Append after cursor -> only new event returned.
    appendEvent(tmp, taskId, "info", "e4");
    const third = readEventsIncremental(tmp, taskId, { offset: second.nextOffset, limit: 10 });
    assert.deepEqual(third.events.map((e) => e.message), ["e4"]);

    // Partial trailing line without newline is not consumed until completed.
    const partialLine = JSON.stringify({ ts: null, level: "info", message: "e5" });
    fs.appendFileSync(file, partialLine, "utf8");
    const beforeNewline = readEventsIncremental(tmp, taskId, { offset: third.nextOffset, limit: 10 });
    assert.deepEqual(beforeNewline.events, []);
    assert.equal(beforeNewline.nextOffset, third.nextOffset);
    fs.appendFileSync(file, "\n", "utf8");
    const afterNewline = readEventsIncremental(tmp, taskId, { offset: third.nextOffset, limit: 10 });
    assert.deepEqual(afterNewline.events.map((e) => e.message), ["e5"]);

    // Truncated/rewritten file (offset > size) resets to 0.
    fs.writeFileSync(file, `${JSON.stringify({ ts: null, level: "info", message: "fresh" })}\n`, "utf8");
    const reset = readEventsIncremental(tmp, taskId, { offset: 999999, limit: 10 });
    assert.equal(reset.reset, true);
    assert.deepEqual(reset.events.map((e) => e.message), ["fresh"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("tail and cursor reads stay bounded and detect a replaced file", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "events-tail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = taskDirOf(root, "demo");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "console-events.jsonl");
  const lines = Array.from({ length: 20000 }, (_, i) => JSON.stringify({ i, text: "日志".repeat(20) }) + "\n").join("");
  fs.writeFileSync(file, lines + '{"i":');
  const read = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, "readSync", (...args) => {
    const n = read(...args);
    bytes += n;
    return n;
  });
  const tail = readEventsIncremental(root, "demo", { tail: true, limit: 250 });
  assert.equal(tail.events[0].i, 19750);
  assert.equal(tail.events.at(-1).i, 19999);
  assert.equal(tail.nextOffset, Buffer.byteLength(lines));
  const page = readEventsIncremental(root, "demo", { offset: 0, limit: 500 });
  assert.equal(page.events.at(-1).i, 499);
  assert.ok(bytes <= 4 * 65536, String(bytes));
  fs.renameSync(file, file + ".old");
  fs.writeFileSync(file, lines);
  const reset = readEventsIncremental(root, "demo", { offset: page.nextOffset, fileId: page.fileId });
  assert.equal(reset.reset, true);
  assert.equal(reset.events[0].i, 0);
});
