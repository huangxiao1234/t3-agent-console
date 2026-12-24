import fs from "node:fs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Windows may briefly keep handles open on recently written task files. Retry
 * cleanup with a delay so tests do not fail on transient EPERM after the
 * assertions have already passed.
 */
export async function removeDir(dir, attempts = 20, delayMs = 150) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === attempts - 1) throw error;
      await sleep(delayMs);
    }
  }
}
