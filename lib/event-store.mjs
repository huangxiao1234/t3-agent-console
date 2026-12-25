import fs from "node:fs";

const CHUNK = 64 * 1024;

// Walk backwards to the separator before the last N complete records.
function tailStart(fd, size, limit) {
  const block = Buffer.allocUnsafe(CHUNK);
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - CHUNK);
    const n = fs.readSync(fd, block, 0, end - start, start);
    for (let i = n - 1; i >= 0; i--) {
      if (block[i] === 10 && --limit < 0) return start + i + 1;
    }
    end = start;
  }
  return 0;
}

export function readEventPage(file, options = {}) {
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(options.limit) || 200)));
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { events: [], nextOffset: 0, fileSize: 0, reset: Boolean(options.offset || options.fileId), hasMore: false };
  }
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const fileSize = Number(stat.size);
    const fileId = [stat.dev, stat.ino, stat.birthtimeNs].join("-");
    const offset = Number(options.offset ?? 0);
    const reset = !Number.isSafeInteger(offset) || offset < 0 || offset > fileSize ||
      Boolean(options.fileId && options.fileId !== fileId);
    let nextOffset = options.tail ? tailStart(fd, fileSize, limit) : reset ? 0 : offset;
    let pos = nextOffset;
    const events = [];
    const fragments = [];
    while (pos < fileSize && events.length < limit) {
      const block = Buffer.allocUnsafe(Math.min(CHUNK, fileSize - pos));
      const n = fs.readSync(fd, block, 0, block.length, pos);
      if (!n) break;
      let start = 0;
      for (let i = 0; i < n; i++) {
        if (block[i] !== 10) continue;
        fragments.push(block.subarray(start, i));
        const line = Buffer.concat(fragments).toString("utf8");
        fragments.length = 0;
        start = i + 1;
        nextOffset = pos + start;
        if (!line.trim()) continue;
        try {
          events.push(JSON.parse(line));
        } catch {
          events.push({ ts: null, level: "info", message: line });
        }
        if (events.length === limit) break;
      }
      if (start < n) fragments.push(block.subarray(start, n));
      pos += n;
    }
    return { events, nextOffset, fileSize, fileId, reset, hasMore: events.length === limit && nextOffset < fileSize };
  } finally {
    fs.closeSync(fd);
  }
}
