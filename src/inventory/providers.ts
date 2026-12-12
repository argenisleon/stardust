import { CATALOG } from "../catalog.js";
import { scanAws } from "./aws.js";
import { STORAGE } from "../storage.js";
import { TELEMETRY_MACHINES, WITNESS_MACHINES } from "../witness/spec.js";
import { REGISTRY_MACHINE } from "../cache/registry.js";
import type { Kind } from "./registry.js";

/**
 * What stardust made in a provider's account, found only by reading: the machines, load balancers, disks
 * and images that carry its tags, labels or names (compile.ts, witness/machines.ts, cache/registry.ts,
 * storage.ts). Only GET requests; nothing is changed. Each resource says whose it is (a cluster, a witness
 * or a cache, by name) and, where the provider or the catalog says, what it costs a month.
 */

type Request = typeof fetch;

export interface Owner { kind: Kind; name: string }

export interface Found {
  provider: string;
  owner: Owner;
  /** Its id in the provider, so two tokens of one account do not count it twice. */
  id: string;
  what: string;
  monthly?: number;
  currency: string;
}

export interface Scan { found: Found[]; notes: string[]; read: Set<string> }

/** A provider's tokens and the files they came from, for the notes. */
export interface Account { provider: "digitalocean" | "vultr" | "hetzner" | "gcp" | "aws"; token: string; project?: string; from: string[] }

/** Who a resource is of, from its tags and its name; undefined when it is not stardust's. */
export function ownerOf(tags: string[], name: string): Owner | undefined {
  const witness = /^stardust-(?:witness|telemetry)-(.+)$/.exec(name);
  if (witness) return { kind: "witness", name: witness[1]! };
  const cache = /^stardust-cache-(.+?)(?:-registry)?$/.exec(name);
  if (cache) return { kind: "cache", name: cache[1]! };
  if (/^stardust-talos-v/.test(name)) return { kind: "cache", name: "?" };
  for (const t of tags) {
    const volumes = /^stardust-(.+)-volumes$/.exec(t);
    if (volumes) return { kind: "cluster", name: volumes[1]! };
    const cluster = /^stardust-(.+)$/.exec(t);
    if (cluster && !cluster[1]!.startsWith("witness-")) return { kind: "cluster", name: cluster[1]! };
  }
  const disk = /^stardust-(.+)-pvc-[0-9a-f-]{16}$/.exec(name);
  if (disk) return { kind: "cluster", name: disk[1]! };
  const image = /^(.+)-talos-v\d+\.\d+\.\d+$/.exec(name);
  return image ? { kind: "cluster", name: image[1]! } : undefined;
}

/** The monthly price of a machine type from the catalog, when stardust knows it. */
function typePrice(provider: keyof typeof CATALOG.providers | "gcp", type: string): number | undefined {
  const p = CATALOG.providers[provider as keyof typeof CATALOG.providers];
  const sizes = p ? Object.values(p.sizes) : [];
  const witness = [WITNESS_MACHINES, TELEMETRY_MACHINES].map((m) => m[provider as keyof typeof WITNESS_MACHINES]).filter(Boolean);
  const registry = provider === "digitalocean" ? [REGISTRY_MACHINE] : [];
  return [...sizes, ...witness, ...registry].find((m) => m.type === type)?.monthly;
}

type Get = <T>(route: string) => Promise<T>;

function getter(base: string, token: string, request: Request): Get {
  return async <T>(route: string): Promise<T> => {
    const res = await request(`${base}${route}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // SAFETY: the documented body of that route of the provider's API.
    return (await res.json()) as T;
  };
}

/** Each kind of resource apart: a token that may not read one kind still reads the others. */
async function each(scan: Scan, provider: string, kinds: [string, () => Promise<Found[]>][]): Promise<void> {
  for (const [kind, read] of kinds) {
    try {
      scan.found.push(...(await read()));
      scan.read.add(`${provider}:${kind}`);
    } catch (err) {
      scan.notes.push(`${provider}: could not list ${kind} (${(err as Error).message})`);
    }
  }
}

const found = (provider: string, owner: Owner | undefined, id: string, what: string, monthly: number | undefined, currency = "USD"): Found[] =>
  owner ? [{ provider, owner, id: `${provider}:${id}`, what, ...(monthly === undefined ? {} : { monthly: Math.round(monthly * 100) / 100 }), currency }] : [];

interface DoDroplet { id: number; name: string; tags?: string[]; size_slug: string; region?: { slug: string }; size?: { price_monthly?: number } }
interface DoLb { id: string; name: string; droplet_ids?: number[]; region?: { slug: string }; size_unit?: number }
interface DoVolume { id: string; name: string; tags?: string[]; size_gigabytes: number; region?: { slug: string } }
interface DoImage { id: number; name: string; size_gigabytes?: number }

async function digitalOcean(a: Account, scan: Scan, request: Request): Promise<void> {
  const get = getter("https://api.digitalocean.com/v2", a.token, request);
  const owners = new Map<number, Owner>();
  await each(scan, "digitalocean", [
    ["droplets", async () => (await get<{ droplets: DoDroplet[] }>("/droplets?per_page=200")).droplets.flatMap((d) => {
      const owner = ownerOf(d.tags ?? [], d.name);
      if (owner) owners.set(d.id, owner);
      return found("digitalocean", owner, `droplet:${d.id}`, `droplet ${d.name} (${d.size_slug}, ${d.region?.slug ?? "?"})`, d.size?.price_monthly);
    })],
    ["load balancers", async () => (await get<{ load_balancers: DoLb[] }>("/load_balancers?per_page=200")).load_balancers.flatMap((lb) => {
      const byDroplet = (lb.droplet_ids ?? []).map((id) => owners.get(id)).find(Boolean);
      const byName = /^(.+)-api$/.exec(lb.name);
      const owner = byDroplet ?? (byName ? { kind: "cluster" as const, name: byName[1]! } : undefined);
      return found("digitalocean", owner, `lb:${lb.id}`, `load balancer ${lb.name} (${lb.region?.slug ?? "?"})`, CATALOG.providers.digitalocean.loadBalancer.monthly * (lb.size_unit ?? 1));
    })],
    ["volumes", async () => (await get<{ volumes: DoVolume[] }>("/volumes?per_page=200")).volumes.flatMap((v) =>
      found("digitalocean", ownerOf(v.tags ?? [], v.name), `volume:${v.id}`, `volume ${v.name} (${v.size_gigabytes} GiB, ${v.region?.slug ?? "?"})`, v.size_gigabytes * STORAGE.usdPerGib))],
    ["images", async () => (await get<{ images: DoImage[] }>("/images?private=true&per_page=200")).images.flatMap((i) =>
      found("digitalocean", ownerOf([], i.name), `image:${i.id}`, `custom image ${i.name}`, (i.size_gigabytes ?? 0.25) * 0.06))],
  ]);
}

interface VultrInstance { id: string; label: string; tags?: string[]; plan: string; region: string }
interface VultrLb { id: string; label: string; region: string; instances?: string[] }
interface VultrBlock { id: string; label: string; size_gb: number; region: string; cost?: number }

async function vultr(a: Account, scan: Scan, request: Request): Promise<void> {
  const get = getter("https://api.vultr.com/v2", a.token, request);
  const owners = new Map<string, Owner>();
  await each(scan, "vultr", [
    ["instances", async () => (await get<{ instances: VultrInstance[] }>("/instances?per_page=500")).instances.flatMap((i) => {
      const owner = ownerOf(i.tags ?? [], i.label);
      if (owner) owners.set(i.id, owner);
      return found("vultr", owner, `instance:${i.id}`, `instance ${i.label} (${i.plan}, ${i.region})`, typePrice("vultr", i.plan));
    })],
    ["load balancers", async () => (await get<{ load_balancers: VultrLb[] }>("/load-balancers?per_page=500")).load_balancers.flatMap((lb) => {
      const byName = /^(.+)-api$/.exec(lb.label);
      const owner = (lb.instances ?? []).map((id) => owners.get(id)).find(Boolean) ?? (byName ? { kind: "cluster" as const, name: byName[1]! } : undefined);
      return found("vultr", owner, `lb:${lb.id}`, `load balancer ${lb.label} (${lb.region})`, CATALOG.providers.vultr.loadBalancer.monthly);
    })],
    ["block storage", async () => (await get<{ blocks: VultrBlock[] }>("/blocks?per_page=500")).blocks.flatMap((b) =>
      found("vultr", ownerOf([], b.label), `block:${b.id}`, `block storage ${b.label} (${b.size_gb} GiB, ${b.region})`, b.cost))],
  ]);
}

interface HServer { id: number; name: string; labels?: Record<string, string>; server_type?: { name: string }; datacenter?: { location?: { name: string } } }
interface HLb { id: number; name: string; labels?: Record<string, string>; location?: { name: string } }

const hetznerOwner = (labels: Record<string, string> = {}): Owner | undefined =>
  labels["stardust-cluster"] ? { kind: "cluster", name: labels["stardust-cluster"] } : labels["stardust-witness"] ? { kind: "witness", name: labels["stardust-witness"] } : undefined;

async function hetzner(a: Account, scan: Scan, request: Request): Promise<void> {
  const get = getter("https://api.hetzner.cloud/v1", a.token, request);
  await each(scan, "hetzner", [
    ["servers", async () => (await get<{ servers: HServer[] }>("/servers?per_page=50")).servers.flatMap((s) =>
      found("hetzner", hetznerOwner(s.labels), `server:${s.id}`, `server ${s.name} (${s.server_type?.name ?? "?"}, ${s.datacenter?.location?.name ?? "?"})`, typePrice("hetzner", s.server_type?.name ?? ""), "EUR"))],
    ["load balancers", async () => (await get<{ load_balancers: HLb[] }>("/load_balancers?per_page=50")).load_balancers.flatMap((lb) =>
      found("hetzner", hetznerOwner(lb.labels), `lb:${lb.id}`, `load balancer ${lb.name} (${lb.location?.name ?? "?"})`, CATALOG.providers.hetzner.loadBalancer.monthly, "EUR"))],
  ]);
}

interface GItem { id: string; name: string; labels?: Record<string, string>; machineType?: string; sizeGb?: string; zone?: string }
type Aggregated = { items?: Record<string, { instances?: GItem[]; disks?: GItem[] }> };

const googleOwner = (labels: Record<string, string> = {}): Owner | undefined =>
  hetznerOwner(labels) ?? (labels["stardust-volumes"] ? { kind: "cluster", name: labels["stardust-volumes"] } : undefined);
const last = (url = "?") => url.split("/").pop()!;

async function google(a: Account, scan: Scan, request: Request): Promise<void> {
  const get = getter(`https://compute.googleapis.com/compute/v1/projects/${a.project}`, a.token, request);
  const all = async (what: "instances" | "disks") => Object.values((await get<Aggregated>(`/aggregated/${what}`)).items ?? {}).flatMap((z) => z[what] ?? []);
  await each(scan, "gcp", [
    ["instances", async () => (await all("instances")).flatMap((i) =>
      found("gcp", googleOwner(i.labels), `instance:${i.id}`, `instance ${i.name} (${last(i.machineType)}, ${last(i.zone)})`, typePrice("gcp", last(i.machineType))))],
    ["disks", async () => (await all("disks")).filter((d) => !d.labels?.["stardust-cluster"]).flatMap((d) =>
      found("gcp", googleOwner(d.labels), `disk:${d.id}`, `disk ${d.name} (${d.sizeGb} GiB, ${last(d.zone)})`, Number(d.sizeGb ?? 0) * 0.1))],
  ]);
}

const SCANNERS: Record<Account["provider"], (a: Account, scan: Scan, request: Request) => Promise<void>> = { digitalocean: digitalOcean, vultr, hetzner, gcp: google, aws: scanAws };

/** Reads every account; a resource seen through two tokens of one account counts once. */
export async function scanAccounts(accounts: Account[], request: Request = fetch): Promise<Scan> {
  const scan: Scan = { found: [], notes: [], read: new Set() };
  await Promise.all(accounts.map((a) => SCANNERS[a.provider](a, scan, request)));
  const seen = new Set<string>();
  scan.found = scan.found.filter((f) => !seen.has(f.id) && seen.add(f.id));
  // A kind one token could not read but another of the same provider did needs no note.
  scan.notes = [...new Set(scan.notes)].filter((n) => !scan.read.has(n.replace(/^(\w+): could not list ([^(]+) \(.*$/, "$1:$2").trim()));
  return scan;
}
