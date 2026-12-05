import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const made: string[] = [];

// node --test runs each file in its own process, so this runs when that file's tests end.
process.once("exit", () => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/**
 * A new directory under the system temp folder, deleted when the test process
 * exits. Each `tofu init` copies the providers into it (hundreds of MB), so
 * leaving them behind fills the disk.
 */
export function tempDir(prefix = "stardust-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
