import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { App } from "./spec.js";

/** The Infisical environment of the linked project to read at start; prod unless the user says otherwise. */
const INFISICAL_ENV = "STARDUST_INFISICAL_ENV";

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

/** The file `infisical init` wrote in a linked folder. */
const linkFile = (folder: string) => [".infisical.json", ".infisical.yaml"].map((f) => path.join(folder, f)).find((f) => existsSync(f))!;

/**
 * The project of a linked folder. A person's session reads it from the folder itself, but a machine
 * identity (a workflow) is refused without --projectId, so it is always passed.
 */
function projectArgs(folder: string): string[] {
  const text = readFileSync(linkFile(folder), "utf8");
  const id = /"?workspaceId"?\s*:\s*"?([0-9a-f-]{36})/i.exec(text)?.[1];
  return id ? ["--projectId", id] : [];
}

const runCli: InfisicalRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile("infisical", args, { cwd, timeout: 60_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const code = (err as NodeJS.ErrnoException).code;
      reject(new Error(code === "ENOENT" ? "the infisical CLI is not installed" : (stderr.trim() || err.message).split("\n").slice(-3).join(" ")));
    });
  });

/** One secret of `infisical export --format json`. */
const Exported = z.array(z.object({ key: z.string(), value: z.string() }));

async function exportVars(args: string[], cwd: string, run: InfisicalRunner): Promise<Record<string, string>> {
  const out = await run(["export", ...args, "--format", "json", "--silent"], cwd);
  return Object.fromEntries(Exported.parse(JSON.parse(out)).map((s) => [s.key, s.value]));
}

/**
 * Fills what the environment lacks (tokens and passwords) with the secrets of the Infisical project the
 * folder is linked to, which should hold only stardust's. What is already set wins. Never throws: without
 * them, stardust asks for them as it always did. Returns a line for the log, or undefined when Infisical is
 * not used here.
 */
export async function credentialsFromInfisical(env: Env, cwd = process.cwd(), run: InfisicalRunner = runCli): Promise<string | undefined> {
  const folder = linkedFolder(cwd);
  if (!folder) return undefined;
  const environment = env[INFISICAL_ENV] || "prod";
  try {
    const vars = await exportVars([...projectArgs(folder), "--env", environment], folder, run);
    const taken = Object.keys(vars).filter((n) => !env[n]).sort();
    for (const n of taken) env[n] = vars[n];
    return `Infisical (${linkFile(folder)}, environment '${environment}'): ${taken.length ? `took ${taken.join(", ")}` : "nothing the environment lacked"}.`;
  } catch (err) {
    return `Could not read the credentials from Infisical: ${(err as Error).message}. Run 'infisical login', or enter them on the page as before.`;
  }
}

/**
 * Saves one secret in the project and environment the folder is linked to, the same ones the
 * credentials are read from. Throws when the folder is not linked.
 */
export async function setLinkedSecret(name: string, value: string, env: Env, cwd = process.cwd(), run: InfisicalRunner = runCli): Promise<string> {
  const folder = linkedFolder(cwd);
  if (!folder) throw new Error("this folder is not linked to an Infisical project: run 'infisical init' in it first");
  const environment = env[INFISICAL_ENV] || "prod";
  await run(["secrets", "set", `${name}=${value}`, ...projectArgs(folder), "--env", environment, "--type", "shared", "--silent"], folder);
  return environment;
}

/** At the start of the CLI and the MCP server: the credentials, and a line on stderr when Infisical is used. */
export async function takeInfisicalCredentials(): Promise<void> {
  const note = await credentialsFromInfisical(process.env);
  if (note) console.error(note);
}

type Source = NonNullable<App["infisical"]>;
export const describeSource = (s: Source) => `Infisical ${s.project} (${s.environment}${s.path === "/" ? "" : `, ${s.path}`})`;

/** The variables of an app kept in Infisical, with a digest that changes when they do. */
export async function infisicalVars(s: Source, run: InfisicalRunner = runCli): Promise<{ vars: Record<string, string>; digest: string }> {
  let vars: Record<string, string>;
  try {
    vars = await exportVars(["--projectId", s.project, "--env", s.environment, "--path", s.path], process.cwd(), run);
  } catch (err) {
    throw new Error(`Could not read the variables from ${describeSource(s)}: ${(err as Error).message}. Run 'infisical login' (or set INFISICAL_TOKEN in CI), and check the project gives this account access.`, { cause: err });
  }
  const sorted = Object.keys(vars).sort().map((k) => [k, vars[k]]);
  return { vars, digest: `i${createHash("sha256").update(JSON.stringify(sorted)).digest("hex").slice(0, 16)}` };
}
