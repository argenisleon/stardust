import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { clusterEntry, otherEntry, readRegistry, record, type Entry, type Kind } from "./registry.js";

/**
 * Backfill of the inventory (registry.ts): what was deployed from a folder before the list existed, found in
 * its .stardust, with the spec file of each when one is found in that folder.
 */

type Env = Record<string, string | undefined>;
const same = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
const SKIP = new Set([".git", ".stardust", "node_modules", ".terraform", "site", "dist"]);

/** The YAML files of a folder and of its subfolders, two levels down: where specs are kept. */
async function yamlFiles(folder: string, depth = 2): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const files = entries.filter((e) => e.isFile() && /\.ya?ml$/.test(e.name)).map((e) => path.join(folder, e.name));
  if (depth === 0) return files;
  const subs = entries.filter((e) => e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith("."));
  const deeper = await Promise.all(subs.map((d) => yamlFiles(path.join(folder, d.name), depth - 1)));
  return [...files, ...deeper.flat()];
}

/** Whether the text is the spec of that kind and name. */
async function isSpecOf(text: string, kind: Kind, name: string): Promise<boolean> {
  if (!new RegExp(`name:\\s*["']?${name}["']?\\s*(#.*)?$`, "m").test(text)) return false;
  const { parseHolder } = await import("../credentials.js");
  try {
    const h = parseHolder(text);
    const k: Kind = "pools" in h ? "cluster" : "kind" in h && h.kind === "cache" ? "cache" : "witness";
    return k === kind && h.name === name;
  } catch {
    // Not a spec of stardust.
    return false;
  }
}

/** The spec file of that kind and name in those folders, if one is found. */
async function findSpecFile(folders: string[], kind: Kind, name: string): Promise<string | undefined> {
  for (const file of (await Promise.all(folders.map((f) => yamlFiles(f)))).flat()) {
    if (await isSpecOf(await readFile(file, "utf8").catch(() => ""), kind, name)) return file;
  }
  return undefined;
}

const exists = (file: string) => stat(file).then(() => true, () => false);

/** Whether the state on disk of a witness or a cache holds anything: one removed keeps an empty state. */
async function hasResources(dir: string): Promise<boolean> {
  const text = await readFile(path.join(dir, "terraform.tfstate"), "utf8").catch(() => "");
  // SAFETY: OpenTofu's state file.
  return text ? ((JSON.parse(text) as { resources?: unknown[] }).resources ?? []).length > 0 : false;
}

async function discoverCluster(dir: string, folder: string): Promise<Entry | undefined> {
  const { loadApplied } = await import("../engine.js");
  const spec = await loadApplied(dir).catch(() => undefined);
  if (!spec) return undefined;
  // SAFETY: written by plan (mcp-tools.ts): the folder of the spec.
  const planned = JSON.parse(await readFile(path.join(dir, "plan-folder.json"), "utf8").catch(() => "{}")) as { baseDir?: string; specFile?: string };
  const specFile = planned.specFile ?? (await findSpecFile([...(planned.baseDir ? [planned.baseDir] : []), folder], "cluster", spec.name));
  const entry = await clusterEntry(spec, dir, specFile, planned.baseDir ?? (specFile ? path.dirname(specFile) : undefined));
  // When it was last applied, not when it was found.
  return { ...entry, changedAt: (await stat(path.join(dir, "applied.yaml"))).mtime.toISOString() };
}

async function discoverOther(dir: string, folder: string, kind: "witness" | "cache", name: string): Promise<Entry | undefined> {
  if (!(await hasResources(dir))) return undefined;
  const changedAt = (await stat(path.join(dir, "terraform.tfstate"))).mtime.toISOString();
  const file = await findSpecFile([folder], kind, name);
  if (!file) return { kind, name, provider: "?", region: "?", workdir: dir, changedAt, monthly: {} };
  const text = await readFile(file, "utf8");
  if (kind === "witness") {
    const w = (await import("../witness/spec.js")).parseWitness(text);
    return { ...otherEntry("witness", w, dir, file, (await import("../witness/compile.js")).witnessCost(w)), changedAt };
  }
  const c = (await import("../cache/spec.js")).parseCache(text);
  return { ...otherEntry("cache", { ...c, region: c.regions.join(",") }, dir, file, (await import("../cache/index.js")).cacheCost(c)), changedAt };
}

/** What a folder of state of `.stardust` holds, by its name: a witness-, a cache- or a cluster. */
function discoverOne(dir: string, folder: string, entry: string): Promise<Entry | undefined> {
  const m = /^(witness|cache)-(.+)$/.exec(entry);
  return m ? discoverOther(dir, folder, m[1] as "witness" | "cache", m[2]!) : discoverCluster(dir, folder);
}

/**
 * What was deployed from `folder` (its .stardust) and is not in the list yet, such as everything deployed
 * before the inventory existed. Adds it and returns it. A cluster counts while its applied spec is there
 * (destroy deletes it); a witness or a cache while its state holds resources.
 */
export async function discover(folder: string, env: Env = process.env): Promise<Entry[]> {
  const base = path.join(path.resolve(folder), ".stardust");
  if (!(await exists(base))) return [];
  const known = await readRegistry(env);
  const added: Entry[] = [];
  for (const d of await readdir(base, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = path.join(base, d.name);
    if (known.some((e) => same(e.workdir, dir))) continue;
    const entry = await discoverOne(dir, path.resolve(folder), d.name).catch(() => undefined);
    if (entry) added.push(entry);
  }
  for (const e of added) await record(e, env);
  return added;
}
