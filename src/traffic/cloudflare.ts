import { cloudflare, type CloudflareAccount, type Call, type Request } from "../cloudflare.js";
import { SpecError } from "../spec.js";
import type { Traffic } from "./index.js";
import type { Routes, Site } from "./routes.js";

/**
 * Cloudflare Load Balancing in front of a main cluster and the one that stands
 * by for it (standby.ts). Each domain of the apps goes to the main cluster
 * while Cloudflare sees it answer, and to the other one when it does not.
 * Cloudflare checks each cluster every minute, from several places.
 *
 * Cloudflare answers the visitors (proxied): the address of the clusters is
 * not what the domain points to, and the change takes no DNS cache time. So a
 * domain whose balancer is deleted has no address in Cloudflare left.
 *
 * What stardust makes is told apart by its names: each cluster's monitor and
 * pool carry the names of both clusters of the pair (POOL), and each domain's
 * balancer the description OWNER. A balancer of the domain without it is
 * someone else's, and is never replaced.
 */

const TRAFFIC = {
  /** Seconds between checks of each cluster, from each place. */
  interval: 60,
  /** A cluster is down after failing this many checks in a row. */
  retries: 2,
};

/** The description of the balancers stardust makes. */
const OWNER = "stardust";

const POOL = {
  /**
   * The monitor's description and the pool's name of a cluster: both clusters
   * of the pair, sorted so that a failover keeps them, and then its own. A
   * pool's name takes letters, digits, hyphens and underscores, and cluster
   * names have no underscore.
   */
  name: (pair: string[], cluster: string) => `stardust_${[...pair].sort().join("_")}_${cluster}`,
  /** Until 2026-12-08: only the cluster's, the same for every pair of the account. Read to rename them. */
  old: (cluster: string) => `stardust-${cluster}`,
};

interface Origin { name: string; address: string; enabled?: boolean; weight?: number }
interface Monitor { id: string; description?: string }
interface Pool { id: string; name: string; enabled: boolean; monitor?: string; origins?: Origin[] }
interface Balancer { id: string; name: string; description?: string; default_pools: string[]; fallback_pool: string }
interface Zone { id: string; name: string }
type Placed = Balancer & { zone: string };

const poolsOf = (b: Balancer) => [...new Set([...b.default_pools, b.fallback_pool])];
const clusterOf = (p: Pool) => p.origins?.[0]?.name ?? p.name;
const hasOrigin = (p: Pool, cluster: string) => !!p.origins?.some((o) => o.name === cluster);

/** Every zone the token sees. */
async function zonesOf(call: Call): Promise<Zone[]> {
  const all: Zone[] = [];
  for (let page = 1; ; page++) {
    const zones = await call<Zone[]>("GET", `/zones?per_page=50&page=${page}`);
    all.push(...zones);
    if (zones.length < 50) return all;
  }
}

/** The zone of Cloudflare that has the domain: the longest of its parents that is one. */
function zoneFor(zones: Zone[], domain: string): Zone {
  const zone = zones.filter((z) => domain === z.name || domain.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0];
  if (!zone) throw new SpecError(`No zone of this Cloudflare account has ${domain}.`);
  return zone;
}

/**
 * The balancers of the zones. A zone in `needed` must answer; any other one the
 * token may see without being allowed its balancers, and is skipped.
 */
async function balancersIn(call: Call, zones: Zone[], needed = new Set<string>()): Promise<Placed[]> {
  const all: Placed[] = [];
  for (const zone of zones) {
    const listed = await call<Balancer[]>("GET", `/zones/${zone.id}/load_balancers`).catch((err: Error) => {
      if (needed.has(zone.id)) throw err;
      return [];
    });
    all.push(...listed.map((b) => ({ ...b, zone: zone.id })));
  }
  return all;
}

/** A cluster's pool, by its name, or by the old one when it was made before it (POOL.old). */
const findPool = (pools: Pool[], pair: string[], cluster: string) =>
  pools.find((p) => p.name === POOL.name(pair, cluster)) ?? pools.find((p) => p.name === POOL.old(cluster) && hasOrigin(p, cluster));

/** Creates or updates what checks a cluster, and its pool. Returns the pool's id. */
async function ensurePool(call: Call, account: string, pair: string[], site: Site, check: Routes["check"]): Promise<string> {
  const base = `/accounts/${account}/load_balancers`;
  const name = POOL.name(pair, site.cluster);
  const monitorBody = {
    type: "https", method: "GET", port: 443, path: check.path, header: { Host: [check.host] },
    // The cluster's own certificate may not be issued yet: the one that stands by gets it only once it receives visitors.
    allow_insecure: true, follow_redirects: true, expected_codes: "2xx",
    interval: TRAFFIC.interval, retries: TRAFFIC.retries, timeout: 5, description: name,
  };
  const monitors = await call<Monitor[]>("GET", `${base}/monitors`);
  const found = monitors.find((m) => m.description === name) ?? monitors.find((m) => m.description === POOL.old(site.cluster));
  const monitor = found
    ? (await call<Monitor>("PUT", `${base}/monitors/${found.id}`, monitorBody)).id
    : (await call<Monitor>("POST", `${base}/monitors`, monitorBody)).id;
  const poolBody = {
    name, description: `Cluster ${site.cluster}, by stardust`, enabled: true, minimum_origins: 1, monitor,
    origins: [{ name: site.cluster, address: site.address, enabled: true, weight: 1 }],
  };
  const pool = findPool(await call<Pool[]>("GET", `${base}/pools`), pair, site.cluster);
  return pool
    ? (await call<Pool>("PUT", `${base}/pools/${pool.id}`, poolBody)).id
    : (await call<Pool>("POST", `${base}/pools`, poolBody)).id;
}

/** Refuses, before changing anything, a domain whose balancer stardust did not make. */
function refuseForeign(balancers: Placed[], domains: string[]): void {
  const foreign = balancers.filter((b) => domains.includes(b.name) && b.description !== OWNER).map((b) => b.name);
  if (!foreign.length) return;
  throw new SpecError(`Cloudflare already has a load balancer for ${foreign.join(", ")} that stardust did not make (its description is not "${OWNER}"), and stardust does not replace it. Delete it in Cloudflare, or set its description to "${OWNER}" to hand it over, and apply again. Nothing was changed.`);
}

/** Every domain to the main cluster, and to the other one when the main one does not answer. Safe to run again. */
export async function ensureTraffic(cf: CloudflareAccount, routes: Routes, request: Request = fetch): Promise<string[]> {
  const call = cloudflare(cf.token, request);
  const zones = await zonesOf(call);
  const wanted = routes.domains.map((domain) => ({ domain, zone: zoneFor(zones, domain).id }));
  const balancers = await balancersIn(call, zones, new Set(wanted.map((w) => w.zone)));
  refuseForeign(balancers, routes.domains);
  const pair = [routes.main.cluster, routes.standby.cluster];
  const main = await ensurePool(call, cf.account, pair, routes.main, routes.check);
  const standby = await ensurePool(call, cf.account, pair, routes.standby, routes.check);
  const lines: string[] = [];
  for (const { domain, zone } of wanted) {
    const body = {
      name: domain, description: OWNER, proxied: true, steering_policy: "off", session_affinity: "none",
      default_pools: [main], fallback_pool: standby,
    };
    const existing = balancers.find((b) => b.zone === zone && b.name === domain);
    if (existing) await call("PUT", `/zones/${zone}/load_balancers/${existing.id}`, body);
    else await call("POST", `/zones/${zone}/load_balancers`, body);
    lines.push(`${domain}: to '${routes.main.cluster}', and to '${routes.standby.cluster}' when '${routes.main.cluster}' does not answer.`);
  }
  // A domain no app has any more would keep sending its visitors to the clusters.
  const stale = balancers.filter((b) => b.description === OWNER && !routes.domains.includes(b.name) && poolsOf(b).some((id) => id === main || id === standby));
  for (const b of stale) {
    await call("DELETE", `/zones/${b.zone}/load_balancers/${b.id}`);
    lines.push(`${b.name}: no app has it any more, so its load balancer in Cloudflare was deleted; the domain has no address there now.`);
  }
  return lines;
}

/**
 * After a failover: every domain only to the new main cluster, and the old one
 * out of the balancer, so that it receives nobody if it comes back.
 */
export async function switchTraffic(cf: CloudflareAccount, domains: string[], to: string, from: string, request: Request = fetch): Promise<string[]> {
  const call = cloudflare(cf.token, request);
  const base = `/accounts/${cf.account}/load_balancers`;
  const pools = await call<Pool[]>("GET", `${base}/pools`);
  const target = findPool(pools, [to, from], to);
  if (!target) throw new SpecError(`Cloudflare has no pool for cluster '${to}': run apply of the cluster that stands by first.`);
  const zones = await zonesOf(call);
  const lines: string[] = [];
  for (const domain of domains) {
    const zone = zoneFor(zones, domain).id;
    const existing = (await call<Balancer[]>("GET", `/zones/${zone}/load_balancers`)).find((b) => b.name === domain);
    if (!existing) throw new SpecError(`Cloudflare has no load balancer for ${domain}.`);
    await call("PATCH", `/zones/${zone}/load_balancers/${existing.id}`, { default_pools: [target.id], fallback_pool: target.id });
    lines.push(`${domain}: only to '${to}'.`);
  }
  const old = findPool(pools, [to, from], from);
  if (old?.enabled) await call("PATCH", `${base}/pools/${old.id}`, { enabled: false });
  if (old) lines.push(`'${from}' is out of the load balancer: it receives no visitors even if it comes back.`);
  return lines;
}

/**
 * apply of the main cluster of a pair: its pool sends the visitors to where it
 * receives them now, in case its load balancer was made again. Makes nothing:
 * without a pool, the standby's apply has not put Cloudflare in front yet.
 */
export async function followAddress(cf: CloudflareAccount, pair: string[], site: Site, request: Request = fetch): Promise<string[]> {
  const call = cloudflare(cf.token, request);
  const base = `/accounts/${cf.account}/load_balancers`;
  const pool = findPool(await call<Pool[]>("GET", `${base}/pools`), pair, site.cluster);
  const origin = pool?.origins?.find((o) => o.name === site.cluster);
  if (!pool || !origin || origin.address === site.address) return [];
  await call("PATCH", `${base}/pools/${pool.id}`, { origins: pool.origins!.map((o) => (o === origin ? { ...o, address: site.address } : o)) });
  return [`Cloudflare's load balancer sends the visitors of '${site.cluster}' to ${site.address} now (it had ${origin.address}).`];
}

export interface Release {
  /** The public addresses of the cluster's load balancers, to tell its pool of the old name from another account's. */
  addresses: string[];
  /** Whether the cluster of that name is deployed from here. */
  deployed: (cluster: string) => Promise<boolean>;
  /** Without it, only says what it would do. */
  apply: boolean;
}

/** The cluster's own pools: by the names of its pairs, or by the old name and its address. */
function ownPools(pools: Pool[], cluster: string, addresses: string[]): Pool[] {
  const own = (p: Pool) => p.name.startsWith("stardust_") && p.name.endsWith(`_${cluster}`) && hasOrigin(p, cluster);
  const old = (p: Pool) => p.name === POOL.old(cluster) && !!p.origins?.some((o) => o.name === cluster && (!addresses.length || addresses.includes(o.address)));
  return pools.filter((p) => own(p) || old(p));
}

/** Whether a pool's cluster still receives visitors: deployed from here, or seen answering by Cloudflare. In doubt, it does. */
async function alive(call: Call, account: string, pool: Pool, deployed: Release["deployed"]): Promise<boolean> {
  if (!pool.enabled) return false;
  if (await deployed(clusterOf(pool))) return true;
  try {
    const health = await call<{ pop_health?: Record<string, { healthy?: boolean }> }>("GET", `/accounts/${account}/load_balancers/pools/${pool.id}/health`);
    return Object.values(health.pop_health ?? {}).some((p) => p.healthy);
  } catch {
    return true;
  }
}

/** What destroy is about: the account's pools, which of them are the cluster's, and where it is told what to change. */
interface Leaving {
  call: Call;
  account: string;
  r: Release;
  byId: Map<string, Pool>;
  mine: Set<string>;
  lines: string[];
}

/**
 * One balancer of stardust with the cluster in it: to the other clusters that
 * still answer, or deleted when none does. Returns the pools it keeps, and the
 * ones of stardust it no longer needs.
 */
async function leaveBalancer(l: Leaving, b: Placed): Promise<{ keeps: string[]; drops: string[] }> {
  const others = poolsOf(b).filter((id) => !l.mine.has(id)).map((id) => l.byId.get(id)).filter((p): p is Pool => !!p);
  const live: Pool[] = [];
  for (const p of others) if (await alive(l.call, l.account, p, l.r.deployed)) live.push(p);
  if (live.length) {
    const keeps = live.map((p) => p.id);
    if (l.r.apply) await l.call("PATCH", `/zones/${b.zone}/load_balancers/${b.id}`, { default_pools: keeps, fallback_pool: keeps[0] });
    l.lines.push(`${b.name}: only to '${live.map(clusterOf).join("', '")}' from now on.`);
    return { keeps, drops: [] };
  }
  if (l.r.apply) await l.call("DELETE", `/zones/${b.zone}/load_balancers/${b.id}`);
  l.lines.push(`${b.name}: its load balancer is deleted, since no cluster is left to send its visitors to. The domain has no address in Cloudflare until it is pointed somewhere else.`);
  return { keeps: [], drops: others.filter((p) => p.name.startsWith("stardust")).map((p) => p.id) };
}

/** The pools to delete: none still in a balancer. Of the cluster's own, only one stardust did not make can still have it. */
function unused(l: Leaving, gone: Set<string>, used: Set<string>): string[] {
  for (const id of [...l.mine].filter((x) => used.has(x))) {
    l.lines.push(`The pool ${l.byId.get(id)!.name} stays: a load balancer stardust did not make uses it. Take it out in Cloudflare.`);
  }
  return [...gone].filter((id) => !used.has(id));
}

/**
 * destroy: takes the cluster out of every balancer of stardust before its
 * machines go. A domain still served by the other cluster goes only to it; one
 * left with no cluster that answers loses its balancer. Then the pools nobody
 * uses go, with their monitors. One line per change.
 */
export async function releaseTraffic(cf: CloudflareAccount, cluster: string, r: Release, request: Request = fetch): Promise<string[]> {
  const call = cloudflare(cf.token, request);
  const base = `/accounts/${cf.account}/load_balancers`;
  const pools = await call<Pool[]>("GET", `${base}/pools`);
  const mine = new Set(ownPools(pools, cluster, r.addresses).map((p) => p.id));
  if (!mine.size) return [];
  const l: Leaving = { call, account: cf.account, r, byId: new Map(pools.map((p) => [p.id, p])), mine, lines: [] };
  const gone = new Set(mine);
  const used = new Set<string>();
  for (const b of await balancersIn(call, await zonesOf(call))) {
    if (b.description !== OWNER || !poolsOf(b).some((id) => mine.has(id))) {
      poolsOf(b).forEach((id) => used.add(id));
      continue;
    }
    const { keeps, drops } = await leaveBalancer(l, b);
    keeps.forEach((id) => used.add(id));
    drops.forEach((id) => gone.add(id));
  }
  const deleted = unused(l, gone, used);
  for (const id of deleted) {
    if (r.apply) await call("DELETE", `${base}/pools/${id}`);
    l.lines.push(`The pool ${l.byId.get(id)!.name} and its health check are deleted.`);
  }
  // A monitor goes with the last pool that uses it.
  const kept = pools.filter((p) => !deleted.includes(p.id)).map((p) => p.monitor);
  const monitors = new Set(deleted.map((id) => l.byId.get(id)!.monitor).filter((m): m is string => !!m && !kept.includes(m)));
  if (r.apply) for (const m of monitors) await call("DELETE", `${base}/monitors/${m}`);
  return l.lines;
}

export function cloudflareTraffic(cf: CloudflareAccount, request: Request = fetch): Traffic {
  return {
    ensure: (routes) => ensureTraffic(cf, routes, request),
    switch: (domains, to, from) => switchTraffic(cf, domains, to.cluster, from, request),
  };
}
