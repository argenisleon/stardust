import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CATALOG } from "../catalog.js";
import { requiredProviders, TOFU_VERSION } from "../tofu-providers.js";
import { EngineError, plannedChanges, tofu, tofuDestroy } from "../engine.js";
import { parseSpec, SpecError, type Spec } from "../spec.js";
import { SCHEMATIC } from "../talos-image.js";
import { MIRRORS, mirrorPatch, REGISTRY_MACHINE, registryResources, type Mirror } from "./registry.js";
import { CACHE_IMAGE, cacheImageName, MIRROR_VAR, MIRROR_VARS, parseCache, type Cache } from "./spec.js";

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
  const registry = c.registry ? registryResources(c) : undefined;
  return {
    terraform: {
      required_version: TOFU_VERSION,
      required_providers: { ...requiredProviders("talos", "digitalocean"), ...registry?.providers },
    },
    resource: { talos_image_factory_schematic: { this: { schematic: SCHEMATIC } }, digitalocean_custom_image: images, ...registry?.resource },
    data: { talos_image_factory_urls: urls },
    ...(registry ? { output: registry.output } : {}),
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

/** About what the cache costs a month: keeping the images and, with a registry, its machine and volume. */
export function cacheCost(c: Cache): { monthly: number; currency: "USD"; line: string } {
  const images = c.talosVersions.length * CACHE_IMAGE.gib * CACHE_IMAGE.monthlyPerGiB;
  const lines = [`${c.talosVersions.length} Talos image(s) of about ${CACHE_IMAGE.gib} GiB, at ${CACHE_IMAGE.monthlyPerGiB.toFixed(2)} USD per GiB`];
  if (!c.registry) return { monthly: images, currency: "USD", line: lines[0]! };
  const volume = c.registry.disk * REGISTRY_MACHINE.volumeGiB;
  lines.push(`the machine of the registry (${REGISTRY_MACHINE.type}): ${REGISTRY_MACHINE.monthly.toFixed(2)} USD`, `its volume of ${c.registry.disk} GiB: ${volume.toFixed(2)} USD`);
  return { monthly: images + REGISTRY_MACHINE.monthly + volume, currency: "USD", line: lines.join("; ") };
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
  plan.notes.push(...registryNotes(c, plan));
  const lost = [...plan.replace, ...plan.delete].filter((a) => a.startsWith("digitalocean_custom_image."));
  if (lost.length) plan.notes.push(...(await removalWarnings(c, path.dirname(dir))));
  return plan;
}

/** What the plan does to the registry: above all, whether the images it keeps are lost. */
function registryNotes(c: Cache, plan: CachePlan): string[] {
  const notes: string[] = [];
  const gone = [...plan.replace, ...plan.delete];
  // Seen on 2026-12-08: a node waits minutes for a registry that is gone before it pulls from the registry itself.
  if (!c.registry && gone.includes("digitalocean_droplet.registry")) notes.push("WARNING: the registry is deleted, with every container image it keeps. The nodes of the clusters that use it keep asking it first and wait for it on every pull: right after applying this, roll out each of those clusters (rollout_plan, or stardust rollout), which takes it out of their nodes without restarting them.");
  else if (gone.includes("digitalocean_volume.registry")) notes.push("WARNING: the volume of the registry is deleted, with every container image it keeps. They are fetched again when a node asks for them. A volume can grow but not shrink: give registry.disk back its size to keep it.");
  else if (gone.includes("digitalocean_droplet.registry")) notes.push("The machine of the registry is replaced: for a few minutes the nodes pull from the registries themselves. Its address, certificate, password and volume stay, so the clusters need no change.");
  if (c.registry) notes.push(`Registry: a machine in ${c.regions[0]} that keeps on ${c.registry.disk} GiB the images of ${MIRRORS.map((m) => m.host).join(", ")} the clusters pull. Private images are not kept in it.`);
  return notes;
}

/** Applies the saved plan. `specFile` goes in the inventory of what this computer deployed. */
export async function applyCache(c: Cache, planId: string, dir = cacheDir(c), specFile?: string): Promise<string> {
  let actual: string;
  try {
    actual = await hash(path.join(dir, PLAN));
  } catch {
    throw new EngineError("No saved plan of the cache. Run stardust cache <file> first.");
  }
  if (actual !== planId) throw new EngineError(`Plan id mismatch: the saved plan is ${actual}, not ${planId}. Plan again and review it.`);
  await tofu(dir, ["apply", "-input=false", "-no-color", "-lock-timeout=10m", PLAN]);
  const inventory = await import("../inventory/registry.js");
  await inventory.recordQuietly(async () => inventory.otherEntry("cache", { ...c, region: c.regions.join(",") }, dir, specFile, cacheCost(c)));
  const kept = `The cache keeps Talos ${c.talosVersions.join(", ")} in ${c.regions.join(", ")}.`;
  if (!c.registry) return kept;
  const m = await mirrorOf(c, dir);
  return `${kept}\n${await awaitRegistry(m)}`;
}

/** The address, certificate and password of the registry of a cache created from here. */
export async function mirrorOf(c: Cache, dir = cacheDir(c)): Promise<Mirror> {
  let out: { registry?: { value?: Mirror } };
  try {
    // SAFETY: the outputs are the ones compileCache declares; anything else is refused below.
    out = JSON.parse(await tofu(dir, ["output", "-json", "-no-color"])) as typeof out;
  } catch {
    out = {};
  }
  const m = out.registry?.value;
  if (!m?.address || !m.ca || !m.password) throw new SpecError(`The registry of cache '${c.name}' is not created from here (${dir}). Run cache_plan and cache_apply (stardust cache <file>) where it was created, or create it.`);
  return m;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The ports of the mirrors that do not answer with the password of the registry, asked at once. */
async function portsDown(m: Mirror, request: typeof fetch, timeoutMs: number): Promise<number[]> {
  const authorization = `Basic ${Buffer.from(`${m.username}:${m.password}`).toString("base64")}`;
  const answers = (port: number) =>
    request(`https://${m.address}:${port}/v2/`, { headers: { authorization }, tls: { ca: m.ca }, signal: AbortSignal.timeout(timeoutMs) }).then((res) => res.ok, () => false);
  const up = await Promise.all(MIRRORS.map((r) => answers(r.port)));
  return MIRRORS.filter((_, i) => !up[i]).map((r) => r.port);
}

/** Waits until every mirror of the registry answers with its password: the machine installs it on its first boot. */
export async function awaitRegistry(m: Mirror, wait = { tries: 60, ms: 10_000 }, request: typeof fetch = fetch): Promise<string> {
  for (let i = 0; ; i++) {
    // Not answering yet is expected at first: cloud-init installs updates and the registry.
    const down = await portsDown(m, request, 10_000);
    if (!down.length) return `Its registry answers at ${m.address}, ports ${MIRRORS[0]!.port} to ${MIRRORS.at(-1)!.port}.`;
    if (i >= wait.tries) throw new EngineError(`The registry was created at ${m.address} but does not answer on port ${down.join(", ")} after ${Math.round((wait.tries * wait.ms) / 60_000)} minutes. If its volume is over 90% full it stops on purpose: give registry.disk more in the cache spec and apply again. Otherwise its console shows cloud-init's log. The clusters still deploy: their nodes pull from the registries themselves.`);
    await sleep(wait.ms);
  }
}

/**
 * Before a cluster is planned: its cache checked (cacheOf) and, when the cache
 * has a registry, its mirrors handed to OpenTofu. Returns what to tell who
 * reads the plan, or nothing without a cache.
 */
export async function useCache(spec: Spec, baseDir: string, clusterDir: string, request: typeof fetch = fetch): Promise<string | undefined> {
  const c = await cacheOf(spec, baseDir);
  const read = (f: string) => readFile(path.join(clusterDir, f), "utf8").catch(() => undefined);
  const before = await read(MIRROR_VARS);
  const mirrors = await writeMirrorVars(c, clusterDir, request);
  // What the nodes that already run are told changes too, and nothing else in a plan or a rollout says so.
  const running = (await read("applied.yaml")) !== undefined ? nodesChange(before, await read(MIRROR_VARS)) : "";
  if (!c) return running.trim() || undefined;
  return `The machines boot from the Talos image that cache '${c.name}' keeps in the account: none is uploaded for this cluster.${MIRRORS_SAY[mirrors]}${running}`;
}

/** What changing the mirrors means for the nodes of a cluster that runs: it reaches them without a restart. */
function nodesChange(before: string | undefined, after: string | undefined): string {
  if (before === after) return "";
  const how = after === undefined ? "they stop asking the registry of the cache and pull from the registries themselves"
    : before === undefined ? "they start pulling through the registry of the cache"
      : "the registry of the cache they pull through has another address or password";
  return ` This changes the configuration of the nodes that already run, without restarting them: ${how}.`;
}

/** How the nodes of the plan stand with the registry of the cache. */
type Mirrors = "none" | "used" | "kept" | "left";

const MIRRORS_SAY: Record<Mirrors, string> = {
  none: "",
  used: " They pull the container images through its registry, and from the registries themselves when it does not have one.",
  // Seen on 2026-12-08: with the machine of the registry off, a node took 2 min 31 s to pull a 2 MB image, waiting for it before going to the registry itself.
  kept: " WARNING: its registry does not answer. If its machine is off, each image the nodes pull takes minutes longer until it answers again: they wait for it before going to the registry itself. If its volume is over 90% full it stopped on purpose and the nodes pull from the registries themselves at their usual speed: give registry.disk more in the cache spec. Either way, apply the cache again (cache_plan, cache_apply).",
  left: " WARNING: its registry does not answer, so this plan leaves the nodes without it: they pull from the registries themselves, as without a registry. It stops answering when its machine is off or its volume is over 90% full (give registry.disk more in the cache spec). Plan again once it answers to give it to them.",
};

/**
 * Before the plan of a cluster: gives OpenTofu the machine configuration that
 * makes its nodes pull through the registry of its cache, or takes it away
 * when the cluster has no cache or its cache has no registry. A registry that
 * does not answer is not given to nodes that do not have it yet.
 */
async function writeMirrorVars(c: Cache | undefined, clusterDir: string, request: typeof fetch, stardust = path.dirname(clusterDir)): Promise<Mirrors> {
  const file = path.join(clusterDir, MIRROR_VARS);
  if (!c?.registry) {
    await rm(file, { force: true });
    return "none";
  }
  const m = await mirrorOf(c, path.join(stardust, `cache-${c.name}`));
  if ((await portsDown(m, request, 8_000)).length) {
    // Only the nodes of a cluster that runs keep it: one created now, or again after a destroy, starts without.
    const exists = (f: string) => readFile(path.join(clusterDir, f), "utf8").then(() => true, () => false);
    if ((await exists(MIRROR_VARS)) && (await exists("applied.yaml"))) return "kept";
    await rm(file, { force: true });
    return "left";
  }
  await mkdir(clusterDir, { recursive: true });
  await writeFile(file, JSON.stringify({ [MIRROR_VAR]: JSON.stringify(mirrorPatch(m)) }));
  return "used";
}

/** Deletes the cache: its images. */
export async function destroyCache(c: Cache, dir = cacheDir(c)): Promise<string> {
  const out = await tofuDestroy(dir);
  await (await import("../inventory/registry.js")).forgetQuietly("cache", dir);
  return out;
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
    ...(c.registry ? ["Its registry goes too, with the container images it keeps: the nodes pull from the registries themselves, as without a cache."] : []),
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
