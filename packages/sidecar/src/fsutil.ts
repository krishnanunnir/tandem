/**
 * Cross-platform file helpers.
 *
 * Windows refuses to rename over a file another process has open (pi, the Rust
 * core, antivirus scanners) with EPERM/EBUSY/EACCES, usually only briefly, so
 * atomic replacement retries before falling back to an in-place write.
 */

import fs from "node:fs";
import path from "node:path";

const RETRY = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleep(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Write `data` to `file` atomically (temp file + rename), creating parent folders. */
export function writeFileAtomic(file: string, data: string | Buffer, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err: any) {
      if (!RETRY.has(err?.code)) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      if (attempt >= 8) {
        // Still locked: replace the contents in place rather than fail the user's action.
        fs.writeFileSync(file, data, { mode });
        fs.rmSync(tmp, { force: true });
        return;
      }
      sleep(10 * 2 ** attempt);
    }
  }
}

/**
 * The canonical path of `p`: symlinks resolved and, on Windows, 8.3 short names
 * expanded (RUNNER~1 → runneradmin), so the same folder always has one spelling.
 */
export function realpath(p: string): string {
  return fs.realpathSync.native(p);
}
