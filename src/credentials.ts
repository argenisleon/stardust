import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { requirements } from "./requirements.js";
import { changeSecrets, decryptSecrets, PASSWORD_ENV, readSecretsFile, secretNames } from "./secrets.js";
import { parseSpec, SpecError, type Spec } from "./spec.js";

/**
 * The tokens and keys of a cluster, kept encrypted on this machine, outside
 * the repository: ~/.stardust/credentials/<cluster>.enc (docs/flujo-usuario.md).
 * Same format and password as the secrets files of the apps (secrets.ts).
 * Variables in the environment always win over the file.
 */

type Env = Record<string, string | undefined>;

export const credentialsFile = (cluster: string, env: Env = process.env): string =>
  path.join(env.STARDUST_HOME || path.join(homedir(), ".stardust"), "credentials", `${cluster}.enc`);

/**
 * Only the names this spec asks for can be kept or loaded: the file cannot set
 * PATH or any other variable. The password of the file is never kept in it.
 */
function allowedNames(spec: Spec): Set<string> {
  return new Set(requirements(spec).map((r) => r.name).filter((n) => n !== PASSWORD_ENV));
}

function password(spec: Spec, env: Env, why: string): string {
  const value = env[PASSWORD_ENV] ?? "";
  if (value.length < 16) throw new SpecError(`${why} ${PASSWORD_ENV} must hold the password of the credentials of '${spec.name}', of at least 16 characters.`);
  return value;
}

/** The names kept for this cluster; readable without the password. */
export async function savedNames(spec: Spec, env: Env = process.env): Promise<string[]> {
  const file = credentialsFile(spec.name, env);
  const text = await readSecretsFile(file);
  return text === undefined ? [] : secretNames(text, file);
}

/** Adds, replaces or removes credentials. Says which, never the values. */
export async function changeCredentials(spec: Spec, change: { set?: Record<string, string>; unset?: string[] }, env: Env = process.env): Promise<string> {
  const allowed = allowedNames(spec);
  const unknown = Object.keys(change.set ?? {}).filter((n) => !allowed.has(n));
  if (unknown.length) throw new SpecError(`Cluster '${spec.name}' does not use ${unknown.join(", ")}. It uses: ${[...allowed].join(", ")}.`);
  const set = Object.fromEntries(Object.entries(change.set ?? {}).map(([k, v]) => [k, v.trim()]));
  const empty = Object.keys(set).filter((k) => !set[k]);
  if (empty.length) throw new SpecError(`Empty value for ${empty.join(", ")}.`);
  const file = credentialsFile(spec.name, env);
  const before = await readSecretsFile(file);
  const result = changeSecrets(before, password(spec, env, "To keep credentials,"), { set, unset: change.unset }, file);
  // Only its owner may read it, though it is encrypted.
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, result.text, { mode: 0o600 });
  const parts = [
    result.added.length ? `added ${result.added.join(", ")}` : "",
    result.changed.length ? `changed ${result.changed.join(", ")}` : "",
    result.removed.length ? `removed ${result.removed.join(", ")}` : "",
  ].filter(Boolean);
  return `Credentials of '${spec.name}' in ${file}: ${parts.join("; ") || "nothing changed"}.`;
}

/** Names this process took from the file, so a later load refreshes them instead of treating them as given by the person. */
const fromFile = new Set<string>();

/**
 * Puts in `env` the credentials of the file that the spec uses and the
 * environment does not already give. Returns the names it took. Asks for the
 * password only when the file has something the environment lacks.
 */
export async function loadCredentials(spec: Spec, env: Env = process.env): Promise<string[]> {
  const file = credentialsFile(spec.name, env);
  const text = await readSecretsFile(file);
  if (text === undefined) return [];
  const allowed = allowedNames(spec);
  const given = (n: string) => !!env[n]?.trim() && !(env === process.env && fromFile.has(n));
  const wanted = secretNames(text, file).filter((n) => allowed.has(n) && !given(n));
  if (!wanted.length) return [];
  const values = decryptSecrets(text, password(spec, env, `${wanted.join(", ")} ${wanted.length > 1 ? "are" : "is"} kept in ${file}; to use ${wanted.length > 1 ? "them" : "it"},`), file);
  for (const n of wanted) {
    env[n] = values[n];
    if (env === process.env) fromFile.add(n);
  }
  return wanted;
}

/** The spec `apply` is about to apply, to load the credentials it uses. */
export async function plannedSpec(dir: string): Promise<Spec | undefined> {
  try {
    return parseSpec(await readFile(path.join(dir, "planned.yaml"), "utf8"));
  } catch {
    return undefined;
  }
}
