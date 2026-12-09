import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isCacheText, parseCache, type Cache } from "./cache/spec.js";
import { cacheRequirements, requirements, witnessRequirements, type Requirement } from "./requirements.js";
import { changeSecrets, decryptSecrets, PASSWORD_ENV, readSecretsFile, secretNames } from "./secrets.js";
import { linkedFolder, saveToInfisical, takeInfisicalCredentials } from "./infisical.js";
import { parseSpec, SpecError, type Spec } from "./spec.js";
import { parseWitness, type Witness } from "./witness/spec.js";

/**
 * The tokens and keys of a cluster, kept encrypted on this machine, outside
 * the repository: ~/.stardust/credentials/<cluster>.enc (docs/user-flow.md).
 * Same format and password as the secrets files of the apps (secrets.ts).
 * Variables in the environment always win over the file.
 */

type Env = Record<string, string | undefined>;

/** What keeps credentials: a cluster, or a witness (witness/) or a cache (cache/), which have a spec of their own. */
export type Holder = Spec | Witness | Cache;
const isCache = (h: Holder): h is Cache => "kind" in h && h.kind === "cache";
const isCluster = (h: Holder): h is Spec => "pools" in h;
export const isWitness = (h: Holder): h is Witness => !isCluster(h) && !isCache(h);
/** A witness's file is witness-<name>.enc, and a cache's cache-<name>.enc, so neither mixes with a cluster of the same name. */
export const keyOf = (h: Holder): string => (isCluster(h) ? h.name : `${isCache(h) ? "cache" : "witness"}-${h.name}`);
export const requirementsOf = (h: Holder): Requirement[] => (isCluster(h) ? requirements(h) : isCache(h) ? cacheRequirements(h) : witnessRequirements(h));
/** The Infisical environment a spec names for its credentials; a witness and a cache name none. */
export const infisicalEnvironmentOf = (h: Holder): string | undefined => (isCluster(h) ? h.credentials?.infisical : undefined);

/** The spec of a file, whichever of the three it is. */
export function parseHolder(text: string): Holder {
  if (isCacheText(text)) return parseCache(text);
  return /^witness:/m.test(text) ? parseWitness(text) : parseSpec(text);
}

/** Where stardust keeps what is of this computer and not of a folder: the credentials, and the list of what is deployed (inventory/). */
export const stardustHome = (env: Env = process.env): string => env.STARDUST_HOME || path.join(homedir(), ".stardust");

export const credentialsFile = (cluster: string, env: Env = process.env): string => path.join(stardustHome(env), "credentials", `${cluster}.enc`);

/**
 * Only the names this spec asks for can be kept or loaded: the file cannot set
 * PATH or any other variable. The password of the file is never kept in it.
 */
function allowedNames(spec: Holder): Set<string> {
  return new Set(requirementsOf(spec).map((r) => r.name).filter((n) => n !== PASSWORD_ENV));
}

function password(spec: Holder, env: Env, why: string): string {
  const value = env[PASSWORD_ENV] ?? "";
  if (value.length < 16) throw new SpecError(`${why} ${PASSWORD_ENV} must hold the password of the credentials of '${spec.name}', of at least 16 characters.`);
  return value;
}

/** The names kept for this cluster; readable without the password. */
export async function savedNames(spec: Holder, env: Env = process.env): Promise<string[]> {
  const file = credentialsFile(keyOf(spec), env);
  const text = await readSecretsFile(file);
  return text === undefined ? [] : secretNames(text, file);
}

/** Adds, replaces or removes credentials. Says which, never the values. */
export async function changeCredentials(spec: Holder, change: { set?: Record<string, string>; unset?: string[] }, env: Env = process.env): Promise<string> {
  const allowed = allowedNames(spec);
  const unknown = Object.keys(change.set ?? {}).filter((n) => !allowed.has(n));
  if (unknown.length) throw new SpecError(`'${spec.name}' does not use ${unknown.join(", ")}. It uses: ${[...allowed].join(", ")}.`);
  const set = Object.fromEntries(Object.entries(change.set ?? {}).map(([k, v]) => [k, v.trim()]));
  const empty = Object.keys(set).filter((k) => !set[k]);
  if (empty.length) throw new SpecError(`Empty value for ${empty.join(", ")}.`);
  const file = credentialsFile(keyOf(spec), env);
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

/** Names taken from a file into an environment: the person did not give them, so a later load does not treat them as given. */
const fromFile = new WeakMap<Env, Set<string>>();

/**
 * Puts in `env` the credentials the spec uses that the person did not give: first the ones kept in
 * Infisical for it (only in the environment of the process), then the ones of its file. Returns the
 * names it took from the file. Asks for the password only when the file has something still lacking.
 *
 * What an earlier load took from a file is removed first when this spec uses it, whichever cluster it
 * was of: one process serves several clusters (test and production), and the token of one must never
 * be used on another that kept none.
 */
export async function loadCredentials(spec: Holder, env: Env = process.env): Promise<string[]> {
  const allowed = allowedNames(spec);
  const taken = fromFile.get(env) ?? new Set<string>();
  fromFile.set(env, taken);
  for (const n of [...taken].filter((n) => allowed.has(n))) {
    delete env[n];
    taken.delete(n);
  }
  if (env === process.env) await takeInfisicalCredentials(infisicalEnvironmentOf(spec));
  const file = credentialsFile(keyOf(spec), env);
  const text = await readSecretsFile(file);
  if (text === undefined) return [];
  const wanted = secretNames(text, file).filter((n) => allowed.has(n) && !env[n]?.trim());
  if (!wanted.length) return [];
  const values = decryptSecrets(text, password(spec, env, `${wanted.join(", ")} ${wanted.length > 1 ? "are" : "is"} kept in ${file}; to use ${wanted.length > 1 ? "them" : "it"},`), file);
  for (const n of wanted) {
    env[n] = values[n];
    taken.add(n);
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

/**
 * Where the new credentials are kept: the Infisical project the folder of the spec is linked
 * to, or the encrypted file of the cluster. Known before anything is created, so a token is
 * never created without a place to keep it.
 */
export function newCredentialsKeeper(spec: Holder, specDir: string, env: Env = process.env): { where: string; save: (values: Record<string, string>) => Promise<string> } {
  const folder = linkedFolder(specDir);
  const keepInEnv = (values: Record<string, string>) => Object.assign(env, values);
  if (folder) {
    return { where: `the Infisical project linked in ${folder}`, save: async (values) => {
      const where = await saveToInfisical(values, folder, env, undefined, infisicalEnvironmentOf(spec));
      keepInEnv(values);
      return `Saved ${Object.keys(values).join(", ")} in ${where}.`;
    } };
  }
  if ((env[PASSWORD_ENV] ?? "").length < 16) throw new SpecError(`To keep the new credentials encrypted, ${PASSWORD_ENV} must be set (at least 16 characters): enter it with credentials, or link the folder to Infisical.`);
  return { where: credentialsFile(keyOf(spec), env), save: async (values) => {
    const said = await changeCredentials(spec, { set: values }, env);
    keepInEnv(values);
    return said;
  } };
}
