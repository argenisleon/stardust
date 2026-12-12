import { deployKey, offeredTypes, zonesOffering } from "./aws.js";
import { awsZone, CATALOG, gcpZone, instanceFor } from "./catalog.js";
import type { CheckResult, Fetch } from "./check.js";
import { digitalOcean } from "./digitalocean-api.js";
import { googleToken, parseServiceAccount } from "./google.js";
import type { Spec } from "./spec.js";
import { TELEMETRY_MACHINES, WITNESS_MACHINES, type Witness } from "./witness/spec.js";

/**
 * Whether the provider offers, right now, every machine type the spec would create in its region. A provider
 * can stop offering a size in a region (DigitalOcean, s-2vcpu-4gb in nyc3, seen on 2026-12-08), and apply then
 * fails with machines already created. Only reads; a lookup that cannot be made is a warning.
 */

type Env = Record<string, string | undefined>;

/** Where a machine type is used in the spec, by the provider's type. */
type Wanted = Map<string, string[]>;

/** What the provider says of the region: the types offered there, and where each type is offered. */
interface Offers {
  here: (type: string) => boolean;
  elsewhere: (type: string) => Promise<string[]>;
}

interface Place {
  provider: Spec["provider"];
  region: string;
  /** Google Cloud and AWS: the zone the machines go in. */
  zone?: string;
  /** The provider's types the spec creates. */
  types: string[];
}

const NAME = "machine sizes";
const timeout = () => AbortSignal.timeout(20_000);

function add(wanted: Wanted, type: string, where: string): void {
  wanted.set(type, [...(wanted.get(type) ?? []), where]);
}

/** Every type a cluster creates: the control plane and each pool (an autoscaled pool grows with the same size). */
function clusterTypes(spec: Spec): Wanted {
  const wanted: Wanted = new Map();
  add(wanted, instanceFor(spec.provider, spec.controlPlane.size).type, `controlPlane (${spec.controlPlane.size})`);
  for (const p of spec.pools) add(wanted, instanceFor(spec.provider, p.size).type, `pool ${p.name} (${p.size})`);
  return wanted;
}

const witnessType = (w: Witness) => (w.telemetry ? TELEMETRY_MACHINES : WITNESS_MACHINES)[w.provider].type;

async function json<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) throw new Error(`${what} answered HTTP ${res.status}`);
  // SAFETY: the documented body of that route; each caller reads only the fields it names, with defaults.
  return (await res.json()) as T;
}

/** A list the answer must have: without it (or empty), nothing can be told of what is offered. */
function listed<T>(list: T[] | undefined, what: string): T[] {
  if (!list?.length) throw new Error(`${what} answered without the list of machine types`);
  return list;
}

/** DigitalOcean: each size lists the regions it is offered in, and whether it is offered at all. */
async function digitalOceanOffers(place: Place, env: Env, request: Fetch): Promise<Offers | undefined> {
  const token = env.DIGITALOCEAN_TOKEN?.trim();
  if (!token) return undefined;
  const body = await json<{ sizes?: { slug: string; available?: boolean; regions?: string[] }[] }>(await digitalOcean(token, request, 20_000)("GET", "/sizes?per_page=200"), "DigitalOcean");
  const regions = new Map(listed(body.sizes, "DigitalOcean").map((s) => [s.slug, s.available === false ? [] : (s.regions ?? [])]));
  return { here: (t) => (regions.get(t) ?? []).includes(place.region), elsewhere: async (t) => regions.get(t) ?? [] };
}

/** Vultr: what a region has in stock now, and where each plan is offered. Both are public: no key is sent. */
async function vultrOffers(place: Place, env: Env, request: Fetch): Promise<Offers | undefined> {
  if (!env.VULTR_API_KEY?.trim()) return undefined;
  const stock = await json<{ available_plans?: string[] }>(await request(`https://api.vultr.com/v2/regions/${encodeURIComponent(place.region)}/availability`, { signal: timeout() }), "Vultr");
  const here = new Set(listed(stock.available_plans, "Vultr"));
  return {
    here: (t) => here.has(t),
    elsewhere: async (t) => {
      const plans = await json<{ plans?: { id: string; locations?: string[] }[] }>(await request("https://api.vultr.com/v2/plans?per_page=500", { signal: timeout() }), "Vultr");
      return plans.plans?.find((p) => p.id === t)?.locations ?? [];
    },
  };
}

interface HetznerDatacenter { location?: { name?: string }; server_types?: { available?: number[] } }

/** Hetzner: each datacenter lists the ids of the server types it has available, by location. */
async function hetznerOffers(place: Place, env: Env, request: Fetch): Promise<Offers | undefined> {
  const token = env.HCLOUD_TOKEN?.trim();
  if (!token) return undefined;
  const get = async <T>(route: string) => json<T>(await request(`https://api.hetzner.cloud/v1/${route}`, { headers: { authorization: `Bearer ${token}` }, signal: timeout() }), "Hetzner");
  const types = await get<{ server_types?: { id: number; name: string }[] }>("server_types?per_page=50");
  const centers = listed((await get<{ datacenters?: HetznerDatacenter[] }>("datacenters?per_page=50")).datacenters, "Hetzner");
  const ids = new Map(listed(types.server_types, "Hetzner").map((t) => [t.name, t.id]));
  const locations = (t: string) => [...new Set(centers.filter((d) => d.server_types?.available?.includes(ids.get(t) ?? -1)).map((d) => d.location?.name ?? ""))].filter(Boolean);
  return { here: (t) => locations(t).includes(place.region), elsewhere: async (t) => locations(t) };
}

/**
 * Google Cloud: a machine type asked of the zone, which answers 404 where it is not offered. A custom type is
 * not listed anywhere, so the zones that have its series (e2-standard-2 for e2-custom-2-4096) stand for it.
 */
async function googleOffers(place: Place, env: Env, request: Fetch): Promise<Offers | undefined> {
  const key = parseServiceAccount(env.GOOGLE_CREDENTIALS ?? "");
  if (typeof key === "string") return undefined;
  const project = env.GOOGLE_PROJECT?.trim() || key.project_id;
  if (!project) return undefined;
  const token = await googleToken(key, request);
  const base = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(project)}`;
  const ask = (url: string) => request(url, { headers: { authorization: `Bearer ${token}` }, signal: timeout() });
  const offered = new Set<string>();
  for (const t of place.types) {
    const res = await ask(`${base}/zones/${place.zone}/machineTypes/${encodeURIComponent(t)}`);
    if (res.ok) offered.add(t);
    else if (res.status !== 404) throw new Error(`Google answered HTTP ${res.status}`);
  }
  return {
    here: (t) => offered.has(t),
    elsewhere: async (t) => {
      const name = t.includes("-custom-") ? `${t.split("-custom-")[0]}-standard-2` : t;
      const body = await json<{ items?: Record<string, { machineTypes?: unknown[] }> }>(await ask(`${base}/aggregated/machineTypes?filter=${encodeURIComponent(`name = "${name}"`)}`), "Google");
      return Object.entries(body.items ?? {}).filter(([, v]) => v.machineTypes?.length).map(([k]) => k.replace(/^zones\//, ""));
    },
  };
}

/** AWS: the instance types the zone offers (DescribeInstanceTypeOfferings), with the deployment's key. */
async function awsOffers(place: Place, env: Env, request: Fetch): Promise<Offers | undefined> {
  const key = deployKey(env);
  if (!key || !place.zone) return undefined;
  const offered = await offeredTypes(key, place.region, place.zone, place.types, request);
  return { here: (t) => offered.has(t), elsewhere: (t) => zonesOffering(key, place.region, t, request) };
}

type Lookup = (place: Place, env: Env, request: Fetch) => Promise<Offers | undefined>;
const OFFERS: Record<Spec["provider"], Lookup> = { digitalocean: digitalOceanOffers, vultr: vultrOffers, hetzner: hetznerOffers, gcp: googleOffers, aws: awsOffers };

/** The places a user would pick first: the regions of the catalog (a zone, by its region), then the rest; at most 8. */
function nearest(provider: Spec["provider"], places: string[]): string[] {
  const known = CATALOG.providers[provider].regions;
  const rank = (p: string) => (known.some((r) => p === r || p.startsWith(`${r}-`)) ? 0 : 1);
  return [...places].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).slice(0, 8);
}

async function missingLine(offers: Offers, place: Place, type: string, uses: string[]): Promise<string> {
  const others = nearest(place.provider, await offers.elsewhere(type).catch(() => []));
  const where = others.length ? `it is offered in ${others.join(", ")}` : "where else it is offered could not be told";
  return `${type} (${uses.join(", ")}) is not offered in ${place.zone ?? place.region} now; ${where}.`;
}

async function sizesIn(place: Place, wanted: Wanted, fix: string, env: Env, request: Fetch): Promise<CheckResult[]> {
  const result = (status: CheckResult["status"], detail: string): CheckResult[] => [{ name: NAME, status, detail }];
  let offers: Offers | undefined;
  try {
    offers = await OFFERS[place.provider](place, env, request);
  } catch (err) {
    // As the other lookups: plan does not stop for one that could not be made.
    return result("warning", `Could not check it: ${(err as Error).message.split("\n")[0]}. Whether ${place.zone ?? place.region} offers ${place.types.join(", ")} is not known; apply fails if it does not.`);
  }
  // Without the provider's token, its own line says it is missing.
  if (!offers) return [];
  const known = offers;
  const missing = [...wanted].filter(([t]) => !known.here(t));
  if (!missing.length) return result("ok", `${CATALOG.providers[place.provider].label} offers ${place.types.join(", ")} in ${place.zone ?? place.region}.`);
  const lines = await Promise.all(missing.map(([t, uses]) => missingLine(known, place, t, uses)));
  return result("failed", `${lines.join(" ")} Apply would fail after creating other resources. ${fix}`);
}

/** Whether every machine a cluster or a witness creates is offered in its region (or zone) now. */
export function checkMachineSizes(holder: Spec | Witness, env: Env = process.env, request: Fetch = fetch): Promise<CheckResult[]> {
  if ("pools" in holder) {
    const wanted = clusterTypes(holder);
    const zone = holder.provider === "gcp" ? gcpZone(holder.region, holder.providers.gcp?.zone) : holder.provider === "aws" ? awsZone(holder.region, holder.providers.aws?.zone) : undefined;
    const fix = `Change region${zone ? ` (or providers.${holder.provider}.zone)` : ""} to one that offers it, or the size (controlPlane.size, pools[].size), and plan again.`;
    return sizesIn({ provider: holder.provider, region: holder.region, zone, types: [...wanted.keys()] }, wanted, fix, env, request);
  }
  const type = witnessType(holder);
  const zone = holder.provider === "gcp" ? gcpZone(holder.region) : undefined;
  const wanted: Wanted = new Map([[type, [`witness ${holder.name}`]]]);
  return sizesIn({ provider: holder.provider, region: holder.region, zone, types: [type] }, wanted, "Change the region of the witness to one that offers it, and plan again.", env, request);
}
