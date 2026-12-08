import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CATALOG } from "../catalog.js";
import { EngineError, plannedChanges, tofu } from "../engine.js";
import { parseSpec, SpecError, type Spec } from "../spec.js";
import { SCHEMATIC } from "../talos-image.js";
import { CACHE_IMAGE, cacheImageName, parseCache, type Cache } from "./spec.js";

/**
 * Creating, changing and deleting the cache, as plan and apply do for a
 * cluster: a saved plan, applied only by its id. Its state stays on disk next
 * to the clusters' (.stardust/cache-<name>), so it is run from the same place.
 */

type Obj = Record<string, unknown>;

export const cacheDir = (c: Cache, base = process.cwd()): string => path.join(base, ".stardust", `cache-${c.name}`);

const PLAN = "plan.bin";
const hash = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 16);
const key = (version: string) => `talos_${version.replace(/[^a-z0-9]/g, "_")}`;

/** The OpenTofu configuration of a cache: one Talos image per version, in its regions. */
export function compileCache(c: Cache): Obj {
  const images = Object.fromEntries(c.talosVersions.map((v) => [key(v), {
    name: cacheImageName(v),
    url: `\${data.talos_image_factory_urls.${key(v)}.urls.disk_image}`,
    regions: c.regions,
    distribution: "Unknown OS",
  }]));
  const urls = Object.fromEntries(c.talosVersions.map((v) => [key(v), {
    talos_version: v, schematic_id: "${talos_image_factory_schematic.this.id}", platform: "digital-ocean", architecture: "amd64",
  }]));
  return {
    terraform: {
      required_version: ">= 1.8.0",
      required_providers: {
        talos: { source: "siderolabs/talos", version: "~> 0.12" },
        digitalocean: { source: "digitalocean/digitalocean", version: "~> 2.109" },
      },
    },
    resource: { talos_image_factory_schematic: { this: { schematic: SCHEMATIC } }, digitalocean_custom_image: images },
    data: { talos_image_factory_urls: urls },
  };
}

export interface CachePlan {
  planId: string;
  create: string[];
  update: string[];
  replace: string[];
  delete: string[];
  notes: string[];
}

/** About what keeping the images costs a month. */
export function cacheCost(c: Cache): { monthly: number; currency: "USD"; line: string } {
  const monthly = c.talosVersions.length * CACHE_IMAGE.gib * CACHE_IMAGE.monthlyPerGiB;
  return { monthly, currency: "USD", line: `${c.talosVersions.length} Talos image(s) of about ${CACHE_IMAGE.gib} GiB, at ${CACHE_IMAGE.monthlyPerGiB.toFixed(2)} USD per GiB` };
}

/** Saves a plan of the cache. */
export async function planCache(c: Cache, dir = cacheDir(c)): Promise<CachePlan> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "main.tf.json"), JSON.stringify(compileCache(c), null, 2));
  await tofu(dir, ["init", "-input=false", "-no-color"]);
  await tofu(dir, ["plan", "-input=false", "-no-color", "-lock-timeout=10m", `-out=${PLAN}`]);
  const plan: CachePlan = { planId: await hash(path.join(dir, PLAN)), ...(await plannedChanges(dir, PLAN)), notes: [] };
  const cost = cacheCost(c);
  plan.notes.push(`Cost: about ${cost.monthly.toFixed(2)} ${cost.currency} per month (${cost.line}), for as long as the cache exists.`);
  plan.notes.push(`Keeps Talos ${c.talosVersions.join(", ")} in ${c.regions.join(", ")}. Uploading an image takes 2 to 5 minutes, once.`);
  const lost = [...plan.replace, ...plan.delete].filter((a) => a.startsWith("digitalocean_custom_image."));
  if (lost.length) plan.notes.push(...(await removalWarnings(c, path.dirname(dir))));
  return plan;
}

/** Applies the saved plan. */
export async function applyCache(c: Cache, planId: string, dir = cacheDir(c)): Promise<string> {
  let actual: string;
  try {
    actual = await hash(path.join(dir, PLAN));
  } catch {
    throw new EngineError("No saved plan of the cache. Run stardust cache <file> first.");
  }
  if (actual !== planId) throw new EngineError(`Plan id mismatch: the saved plan is ${actual}, not ${planId}. Plan again and review it.`);
  await tofu(dir, ["apply", "-input=false", "-no-color", "-lock-timeout=10m", PLAN]);
  return `The cache keeps Talos ${c.talosVersions.join(", ")} in ${c.regions.join(", ")}.`;
}

/** Deletes the cache: its images. */
export async function destroyCache(c: Cache, dir = cacheDir(c)): Promise<string> {
  return tofu(dir, ["destroy", "-auto-approve", "-input=false", "-no-color"]);
}

/** The clusters deployed from this folder whose spec names a cache. */
export async function clustersWithCache(stardust = path.join(process.cwd(), ".stardust")): Promise<string[]> {
  const folders = await readdir(stardust).catch(() => [] as string[]);
  const names: string[] = [];
  for (const folder of folders) {
    const text = await readFile(path.join(stardust, folder, "applied.yaml"), "utf8").catch(() => undefined);
    if (text === undefined) continue;
    try {
      if (parseSpec(text).cache) names.push(folder);
    } catch {
      // Not the spec of a cluster this version reads: it cannot name a cache.
    }
  }
  return names.sort();
}

/** What deleting the cache, or an image of it, means for the clusters that use it. */
export async function removalWarnings(c: Cache, stardust = path.join(process.cwd(), ".stardust")): Promise<string[]> {
  const clusters = await clustersWithCache(stardust);
  return [
    "The machines that already run keep running: they do not read the image again.",
    clusters.length
      ? `WARNING: ${clusters.join(", ")} (deployed from here) take the Talos image from a cache. Without it they cannot create a machine: a rollout, a node the autoscaler adds and a new apply fail. Take the cache line out of their specs first, or keep the cache.`
      : "No cluster deployed from here names a cache. One deployed from another computer that does could not create machines without it.",
    `Cache '${c.name}' can be created again later with the same spec.`,
  ];
}

/**
 * The cache a cluster names, read from the folder of its spec, checked against
 * the cluster: it must keep its Talos version where its machines are.
 */
export async function cacheOf(spec: Spec, baseDir: string): Promise<Cache | undefined> {
  if (!spec.cache) return undefined;
  const text = await readFile(path.resolve(baseDir, spec.cache), "utf8").catch(() => {
    throw new SpecError(`The cache spec ${spec.cache} was not found in ${baseDir}: cache is a path from the folder of the cluster's spec.`);
  });
  const c = parseCache(text);
  const version = spec.talosVersion ?? CATALOG.talosVersion;
  const how = `Add it there, then run cache_plan and cache_apply (stardust cache ${spec.cache}), which takes a few minutes, and plan again.`;
  if (c.provider !== spec.provider) throw new SpecError(`Cache '${c.name}' is in ${c.provider}, and cluster '${spec.name}' in ${spec.provider}: an image is kept in the account the machines are created in.`);
  if (!c.talosVersions.includes(version)) throw new SpecError(`Cache '${c.name}' does not keep Talos ${version}, which cluster '${spec.name}' uses (it keeps ${c.talosVersions.join(", ")}). ${how}`);
  if (!c.regions.includes(spec.region)) throw new SpecError(`Cache '${c.name}' does not keep the image in ${spec.region}, where cluster '${spec.name}' is (it keeps it in ${c.regions.join(", ")}). ${how}`);
  return c;
}
