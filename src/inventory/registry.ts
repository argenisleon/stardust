import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { estimate } from "../cost.js";
import { stardustHome } from "../credentials.js";
import { SpecError, type Spec } from "../spec.js";

/**
 * What this computer deployed, kept in the stardust home next to the credentials (~/.stardust/inventory.json,
 * or $STARDUST_HOME): a line per cluster, witness and cache, written by their apply and taken out by their
 * destroy or remove. Each keeps its state in .stardust/<name> of the folder it was deployed from, so without
 * this list nothing says where they all are. It holds no secret: names, places and estimates.
 */

type Env = Record<string, string | undefined>;
export type Kind = "cluster" | "witness" | "cache";

export interface Entry {
  kind: Kind;
  name: string;
  provider: string;
  region: string;
  /** The spec file, when known: a spec given as text to plan has none. */
  specFile?: string;
  /** The folder of its state: .stardust/<name> of where it was deployed from. */
  workdir: string;
  changedAt: string;
  /** The estimate of its monthly cost when it was last applied, per currency. */
  monthly: Record<string, number>;
  /** A cluster: the witness it sends its metrics and logs to (platform.telemetry). */
  witness?: { name: string; specFile: string };
}

export const registryFile = (env: Env = process.env): string => path.join(stardustHome(env), "inventory.json");

const same = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

export async function readRegistry(env: Env = process.env): Promise<Entry[]> {
  const text = await readFile(registryFile(env), "utf8").catch(() => undefined);
  if (text === undefined) return [];
  try {
    // SAFETY: written by writeRegistry below.
    return (JSON.parse(text) as { entries?: Entry[] }).entries ?? [];
  } catch {
    throw new SpecError(`${registryFile(env)} is not valid JSON. Fix it or delete it: the next apply, and inventory with folders, write it again.`);
  }
}

/** Written whole to another file first, so a process cut off half way never leaves half a list. */
async function writeRegistry(entries: Entry[], env: Env): Promise<void> {
  const file = registryFile(env);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const sorted = [...entries].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.workdir.localeCompare(b.workdir));
  await writeFile(`${file}.tmp`, JSON.stringify({ entries: sorted }, null, 2) + "\n", { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

/** Adds an entry, or replaces the one with the same kind and folder of state. */
export async function record(entry: Entry, env: Env = process.env): Promise<void> {
  const rest = (await readRegistry(env)).filter((e) => !(e.kind === entry.kind && same(e.workdir, entry.workdir)));
  await writeRegistry([...rest, entry], env);
}

/** Takes out what was deployed from that folder of state; nothing when it was not listed. */
export async function forget(kind: Kind, workdir: string, env: Env = process.env): Promise<void> {
  const all = await readRegistry(env);
  const rest = all.filter((e) => !(e.kind === kind && same(e.workdir, path.resolve(workdir))));
  if (rest.length !== all.length) await writeRegistry(rest, env);
}

/**
 * Recording never stops the command that deployed: the machines exist whether the list could be written or
 * not, and inventory finds them in the provider anyway (as left over).
 */
export async function recordQuietly(entry: () => Promise<Entry>, env: Env = process.env): Promise<void> {
  await Promise.resolve().then(entry).then((e) => record(e, env)).catch(() => undefined);
}

export async function forgetQuietly(kind: Kind, workdir: string, env: Env = process.env): Promise<void> {
  await forget(kind, workdir, env).catch(() => undefined);
}

const now = () => new Date().toISOString();

/** The witness a cluster sends its telemetry to, read from its spec's folder; none when it cannot be read. */
async function telemetryWitnessOf(spec: Spec, baseDir: string | undefined): Promise<Entry["witness"]> {
  const file = spec.platform?.telemetry?.witness;
  if (!file || !baseDir) return undefined;
  const full = path.resolve(baseDir, file);
  try {
    const { parseWitness } = await import("../witness/spec.js");
    return { name: parseWitness(await readFile(full, "utf8")).name, specFile: full };
  } catch {
    return undefined;
  }
}

export async function clusterEntry(spec: Spec, workdir: string, specFile?: string, baseDir = specFile ? path.dirname(specFile) : undefined): Promise<Entry> {
  const witness = await telemetryWitnessOf(spec, baseDir);
  return {
    kind: "cluster", name: spec.name, provider: spec.provider, region: spec.region,
    ...(specFile ? { specFile: path.resolve(specFile) } : {}),
    workdir: path.resolve(workdir), changedAt: now(), monthly: estimate(spec).totals,
    ...(witness ? { witness } : {}),
  };
}

/** A witness's or a cache's entry, with the cost its module computes (witness/compile.ts, cache/index.ts). */
export function otherEntry(
  kind: "witness" | "cache", h: { name: string; provider: string; region: string }, workdir: string, specFile: string | undefined, cost: { monthly: number; currency: string },
): Entry {
  return {
    kind, name: h.name, provider: h.provider, region: h.region,
    ...(specFile ? { specFile: path.resolve(specFile) } : {}),
    workdir: path.resolve(workdir), changedAt: now(), monthly: { [cost.currency]: Math.round(cost.monthly * 100) / 100 },
  };
}

/** What can be named with `cluster:` or `witness:` of the read tools, by kind. */
export async function resolveEntry(kind: Kind, name: string, env: Env = process.env): Promise<Entry> {
  const all = (await readRegistry(env)).filter((e) => e.kind === kind);
  const found = all.filter((e) => e.name === name);
  if (found.length === 1) return found[0]!;
  const list = (es: Entry[]) => es.map((e) => `${e.name} (${e.provider} ${e.region}${e.specFile ? `, ${e.specFile}` : `, state in ${e.workdir}`})`).join("; ");
  if (found.length > 1) throw new SpecError(`There are ${found.length} ${kind}s named '${name}', deployed from different folders: ${list(found)}. Give specFile instead.`);
  const known = all.length ? `The ${kind}s this computer knows: ${list(all)}.` : `This computer knows no ${kind} yet.`;
  throw new SpecError(`No ${kind} named '${name}' in the inventory (${registryFile(env)}). ${known} One deployed before the inventory existed, or from another folder, is added by inventory with that folder (folders), or give specFile.`);
}
