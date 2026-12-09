import { readFile } from "node:fs/promises";
import path from "node:path";
import { isCacheText, parseCache, type Cache } from "../cache/spec.js";
import { parseSpec, type Spec } from "../spec.js";
import { parseWitness, type Witness } from "../witness/spec.js";

/**
 * The specs of a deployment, from the ones given and every spec they point to:
 * the other cluster of a pair, the main cluster of a standby, the witnesses of
 * telemetry, monitor and traffic, and the cache. Each file is read once, keyed
 * by its absolute path. Only spec files are read: never a secrets file, nor
 * Infisical.
 */

export type Loaded =
  | { kind: "cluster"; file: string; spec: Spec }
  | { kind: "witness"; file: string; witness: Witness }
  | { kind: "cache"; file: string; cache: Cache }
  | { kind: "missing"; file: string; reason: string };

export interface Collection {
  /** By absolute path, in the order they were found. */
  items: Map<string, Loaded>;
}

export type ReadText = (file: string) => Promise<string>;

const readText: ReadText = (file) => readFile(file, "utf8");

/** The absolute path of a reference of a spec, from the folder of that spec. */
export const refOf = (from: string, rel: string): string => path.resolve(path.dirname(from), rel);

/** The files a cluster spec points to. */
export function referencesOf(spec: Spec): string[] {
  const traffic = spec.pair?.traffic ?? spec.standby?.traffic;
  const monitor = spec.monitor;
  return [
    spec.pair?.with,
    spec.standby?.of,
    spec.platform?.telemetry?.witness,
    typeof monitor === "object" ? monitor.witness : undefined,
    ...(typeof traffic === "object" ? traffic.witness : []),
    spec.cache,
  ].filter((r): r is string => r !== undefined);
}

function parseLoaded(file: string, text: string): Loaded {
  if (/^witness:/m.test(text)) return { kind: "witness", file, witness: parseWitness(text) };
  if (isCacheText(text)) return { kind: "cache", file, cache: parseCache(text) };
  return { kind: "cluster", file, spec: parseSpec(text) };
}

async function load(file: string, read: ReadText): Promise<Loaded> {
  try {
    return parseLoaded(file, await read(file));
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? "file not found" : (err as Error).message.split("\n").slice(0, 3).join(" ");
    return { kind: "missing", file, reason };
  }
}

/**
 * Reads the specs given and follows their references. A file that is missing
 * or not valid is kept as `missing`, so the map still shows the rest.
 *
 * The seam for the inventory: when clusters can be named (`cluster: "<name>"`)
 * or the whole inventory asked for, they are turned into spec files before
 * this, and the rest stays the same.
 */
export async function collect(files: string[], read: ReadText = readText): Promise<Collection> {
  const items = new Map<string, Loaded>();
  const queue = files.map((f) => path.resolve(f));
  while (queue.length) {
    const file = queue.shift()!;
    if (items.has(file)) continue;
    const loaded = await load(file, read);
    items.set(file, loaded);
    if (loaded.kind === "cluster") queue.push(...referencesOf(loaded.spec).map((r) => refOf(file, r)));
  }
  return { items };
}
