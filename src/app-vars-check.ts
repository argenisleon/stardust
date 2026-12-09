import path from "node:path";
import type { CheckResult } from "./check.js";
import { describeSource, infisicalVars, type InfisicalRunner } from "./infisical.js";
import { decryptSecrets, PASSWORD_ENV, readSecretsFile } from "./secrets.js";
import type { App, Spec } from "./spec.js";

/**
 * Whether apply will be able to read the secret variables of the apps: each `secrets` file is there and opens
 * with the password apply will use, and each Infisical project, environment and folder can be read with the
 * session or token apply will use. Without this, plan said nothing would fail and apply created the machines
 * to fail at the step that reads the variables (seen on 2026-12-08). Only reads, and only counts the
 * variables: no value leaves this file.
 */

type Env = Record<string, string | undefined>;
type Level = "ok" | "warning" | "failed";
interface Finding {
  level: Level;
  text: string;
}
type Source = NonNullable<App["infisical"]>;

const variables = (n: number) => `${n} variable${n === 1 ? "" : "s"}`;
const worst = (all: Finding[]): Level => (all.some((f) => f.level === "failed") ? "failed" : all.some((f) => f.level === "warning") ? "warning" : "ok");
const summary = (name: string, all: Finding[]): CheckResult => ({ name, status: worst(all), detail: all.map((f) => f.text).join(" ") });

/** The apps that read the same file or source, so each is opened once and every app is named. */
function byKey<T>(apps: App[], key: (a: App) => T | undefined): Map<string, { value: T; apps: string[] }> {
  const out = new Map<string, { value: T; apps: string[] }>();
  for (const app of apps) {
    const value = key(app);
    if (value === undefined) continue;
    const id = JSON.stringify(value);
    const held = out.get(id) ?? { value, apps: [] };
    held.apps.push(`'${app.name}'`);
    out.set(id, held);
  }
  return out;
}
const named = (apps: string[]) => `${apps.length > 1 ? "Apps" : "App"} ${apps.join(", ")}`;

const CREATE = "Create it with app_secrets_edit (secrets-set from the command line), or fix the path in the spec.";

async function fileFinding(file: string, apps: string[], baseDir: string, password: string): Promise<Finding> {
  const text = await readSecretsFile(path.resolve(baseDir, file));
  if (text === undefined) return { level: "failed", text: `${named(apps)}: ${file} does not exist in ${baseDir}. ${CREATE}` };
  if (password.length < 16) return { level: "failed", text: `${named(apps)}: ${file} cannot be opened: ${PASSWORD_ENV} is not set. Enter it with credentials (or keep it in Infisical).` };
  try {
    const n = Object.keys(decryptSecrets(text, password, file)).length;
    if (!n) return { level: "warning", text: `${named(apps)}: ${file} holds no variables; the app starts with none of its own. Add them with app_secrets_edit.` };
    return { level: "ok", text: `${named(apps)}: ${file} opens, ${variables(n)}.` };
  } catch (err) {
    const wrong = (err as Error).message.includes("does not open");
    const why = wrong ? `${PASSWORD_ENV} does not open it: it is not the password the file was made with. Enter the right one with credentials` : `${(err as Error).message} Edit it with app_secrets_edit`;
    return { level: "failed", text: `${named(apps)}: ${file} cannot be read. ${why}.` };
  }
}

/** Every `secrets` file of the apps, from the folder of the spec. Nothing when no app has one. */
export async function checkSecretsFiles(spec: Spec, baseDir: string, env: Env = process.env): Promise<CheckResult[]> {
  const files = byKey(spec.apps ?? [], (a) => a.secrets);
  if (!files.size) return [];
  const password = env[PASSWORD_ENV] ?? "";
  const all = await Promise.all([...files.values()].map(({ value, apps }) => fileFinding(value, apps, baseDir, password)));
  return [summary("secrets files", all)];
}

/** Why the CLI could not read a project, in words that say what to do; `reached` false when Infisical did not answer. */
export function infisicalReason(message: string): { reached: boolean; reason: string } {
  const m = message.toLowerCase();
  if (m.includes("not installed")) return { reached: true, reason: "the infisical CLI is not installed on this computer, and apply reads the variables with it: install it" };
  if (/dial tcp|no such host|connection (error|refused|reset)|timed? ?out|etimedout|econn|network is unreachable/.test(m)) return { reached: false, reason: `Infisical could not be reached (${message})` };
  if (/project with id .* not found/.test(m)) return { reached: true, reason: "the project was not found: check the project id in the spec (Project Settings in Infisical)" };
  if (/folder with path .* not found/.test(m)) return { reached: true, reason: "the environment or the folder was not found in the project: check `environment` (its slug, such as prod) and `path` in the spec" };
  if (/token|login|session|unauthori[sz]ed|401/.test(m)) return { reached: true, reason: "not logged in, or the session or INFISICAL_TOKEN was refused: run 'infisical login' (or set INFISICAL_TOKEN of a machine identity in CI)" };
  if (/403|forbidden|not allowed|permission/.test(m)) return { reached: true, reason: "no access: the account or machine identity apply uses cannot read this project; give it access in Infisical (Access Control of the project)" };
  return { reached: true, reason: message };
}

async function sourceFinding(source: Source, apps: string[], run: InfisicalRunner | undefined): Promise<Finding> {
  const where = `${named(apps)}: ${describeSource(source)}`;
  try {
    const n = Object.keys((await infisicalVars(source, run)).vars).length;
    if (!n) return { level: "warning", text: `${where} is empty; the app would start with none of its variables. Is it the right environment? Another one of the project may hold them.` };
    return { level: "ok", text: `${where} can be read, ${variables(n)}.` };
  } catch (err) {
    // infisicalVars wraps what the CLI said, which is what tells the reason.
    const { reached, reason } = infisicalReason(((err as Error).cause as Error | undefined)?.message ?? (err as Error).message);
    return { level: reached ? "failed" : "warning", text: `${where} cannot be read: ${reason}.` };
  }
}

/** Every Infisical project, environment and folder the apps read, with the CLI session or token apply will use. */
export async function checkInfisicalSources(spec: Spec, run?: InfisicalRunner): Promise<CheckResult[]> {
  const sources = byKey(spec.apps ?? [], (a) => a.infisical);
  if (!sources.size) return [];
  const all = await Promise.all([...sources.values()].map(({ value, apps }) => sourceFinding(value, apps, run)));
  return [summary("infisical", all)];
}
