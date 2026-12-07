import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PASSWORD_ENV } from "./secrets.js";

/** The passwords stardust can take from Infisical; never the tokens, which stay in ~/.stardust. */
export const INFISICAL_NAMES = [PASSWORD_ENV, "STARDUST_BACKUP_PASSWORD"] as const;
/** The Infisical environment to read; prod unless the user says otherwise. */
export const INFISICAL_ENV = "STARDUST_INFISICAL_ENV";

type Env = Record<string, string | undefined>;
/** Runs the infisical CLI and returns its stdout; replaced by a fake in tests. */
export type InfisicalRunner = (args: string[], cwd: string) => Promise<string>;

/** The folder `infisical init` linked to a project: this one or the closest parent. */
export function linkedFolder(start: string): string | undefined {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".infisical.yaml")) || existsSync(path.join(dir, ".infisical.json"))) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}

const runCli: InfisicalRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile("infisical", args, { cwd, timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const code = (err as NodeJS.ErrnoException).code;
      reject(new Error(code === "ENOENT" ? "the infisical CLI is not installed" : (stderr.trim() || err.message).split("\n").slice(-3).join(" ")));
    });
  });

/** One secret of `infisical secrets get -o json`; older CLI versions name the fields key and value. */
const CliSecret = z.object({
  secretKey: z.string().optional(),
  key: z.string().optional(),
  secretValue: z.string().optional(),
  value: z.string().optional(),
});

function parseSecrets(out: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const s of z.array(CliSecret).parse(JSON.parse(out))) {
    const key = s.secretKey ?? s.key;
    const value = s.secretValue ?? s.value;
    if (key && value !== undefined && value !== "*not found*") values.set(key, value);
  }
  return values;
}

/**
 * Fills the stardust passwords missing from `env` with the ones kept in Infisical, when the folder is linked
 * to an Infisical project. Never throws: without them, stardust asks for the password as it always did.
 * Returns a line for the log, or undefined when Infisical is not used here.
 */
export async function passwordsFromInfisical(env: Env, cwd = process.cwd(), run: InfisicalRunner = runCli): Promise<string | undefined> {
  const missing = INFISICAL_NAMES.filter((n) => !env[n]);
  const folder = missing.length ? linkedFolder(cwd) : undefined;
  if (!folder) return undefined;
  const environment = env[INFISICAL_ENV] || "prod";
  try {
    const values = parseSecrets(await run(["secrets", "get", ...missing, "--env", environment, "-o", "json", "--silent"], folder));
    const found = missing.filter((n) => values.has(n));
    for (const n of found) env[n] = values.get(n);
    return found.length
      ? `Took ${found.join(" and ")} from Infisical (environment '${environment}').`
      : `Infisical (environment '${environment}') has none of ${missing.join(", ")}.`;
  } catch (err) {
    return `Could not read the passwords from Infisical: ${(err as Error).message}. Run 'infisical login', or enter the password on the page as before.`;
  }
}
