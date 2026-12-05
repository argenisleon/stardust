import { cloudflare, type CloudflareAccount, type Call, type Request } from "./cloudflare.js";
import { INGRESS } from "./ingress.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * Cloudflare Load Balancing in front of a main cluster and the one that stands
 * by for it (standby.ts). Each domain of the apps goes to the main cluster
 * while Cloudflare sees it answer, and to the other one when it does not.
 * Cloudflare checks each cluster every minute, from several places.
 *
 * Cloudflare answers the visitors (proxied): the address of the clusters is
 * not what the domain points to, and the change takes no DNS cache time.
 */

export const TRAFFIC = {
  /** Seconds between checks of each cluster, from each place. */
  interval: 60,
  /** A cluster is down after failing this many checks in a row. */
  retries: 2,
};

/** Where a cluster receives visitors. */
export interface Site {
  cluster: string;
  address: string;
}

export interface Routes {
  domains: string[];
  /** What Cloudflare asks each cluster to see that it works. */
  check: { host: string; path: string };
  main: Site;
  standby: Site;
}

/** The load balancer of the pool that sends HTTPS to the cluster's ingress. */
export function siteOf(spec: Spec, addresses: Record<string, string>): Site {
  const pool = spec.pools.find((p) => p.loadBalancer?.ports.some((x) => x.listen === 443 && x.target === INGRESS.httpsPort) && p.count > 0);
  if (!pool) throw new SpecError(`Cluster '${spec.name}' has no pool load balancer that sends 443 to ${INGRESS.httpsPort}: Cloudflare would have nowhere to send its visitors.`);
  const address = addresses[pool.name];
  if (!address) throw new SpecError(`The address of the load balancer of pool '${pool.name}' of cluster '${spec.name}' is not known yet. Run plan and apply of that cluster.`);
  return { cluster: spec.name, address };
}

/** The domains the standby cluster serves, which the main one must serve too. */
export function routesOf(main: Spec, mainAddresses: Record<string, string>, standby: Spec, standbyAddresses: Record<string, string>): Routes {
  const apps = (standby.apps ?? []).filter((a) => a.domain);
  const domains = apps.map((a) => a.domain!);
  const served = new Set((main.apps ?? []).map((a) => a.domain).filter(Boolean));
  const missing = domains.filter((d) => !served.has(d));
  if (missing.length) throw new SpecError(`Cluster '${main.name}' has no app for ${missing.join(", ")}: both clusters must serve the same domains.`);
  const first = apps[0]!;
  return {
    domains,
    check: { host: first.domain!, path: first.healthcheck ?? "/" },
    main: siteOf(main, mainAddresses),
    standby: siteOf(standby, standbyAddresses),
  };
}

const nameOf = (cluster: string) => `stardust-${cluster}`;

interface Monitor { id: string; description?: string }
interface Pool { id: string; name: string; enabled: boolean }
interface Balancer { id: string; name: string; default_pools: string[]; fallback_pool: string }

/** The zone of Cloudflare that has the domain: the longest of its parents that is one. */
async function zoneOf(call: Call, domain: string): Promise<string> {
  const labels = domain.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const zones = await call<{ id: string; name: string }[]>("GET", `/zones?name=${labels.slice(i).join(".")}`);
    if (zones[0]) return zones[0].id;
  }
  throw new SpecError(`No zone of this Cloudflare account has ${domain}.`);
}

/** Creates or updates what checks a cluster, and its pool. Returns the pool's id. */
async function ensurePool(call: Call, account: string, site: Site, check: Routes["check"]): Promise<string> {
  const base = `/accounts/${account}/load_balancers`;
  const description = nameOf(site.cluster);
  const monitorBody = {
    type: "https", method: "GET", port: 443, path: check.path, header: { Host: [check.host] },
    // The cluster's own certificate may not be issued yet: the one that stands by gets it only once it receives visitors.
    allow_insecure: true, follow_redirects: true, expected_codes: "2xx",
    interval: TRAFFIC.interval, retries: TRAFFIC.retries, timeout: 5, description,
  };
  const monitors = await call<Monitor[]>("GET", `${base}/monitors`);
  const found = monitors.find((m) => m.description === description);
  const monitor = found
    ? (await call<Monitor>("PUT", `${base}/monitors/${found.id}`, monitorBody)).id
    : (await call<Monitor>("POST", `${base}/monitors`, monitorBody)).id;
  const poolBody = {
    name: description, description: `Cluster ${site.cluster}, by stardust`, enabled: true, minimum_origins: 1, monitor,
    origins: [{ name: site.cluster, address: site.address, enabled: true, weight: 1 }],
  };
  const pools = await call<Pool[]>("GET", `${base}/pools`);
  const pool = pools.find((p) => p.name === description);
  return pool
    ? (await call<Pool>("PUT", `${base}/pools/${pool.id}`, poolBody)).id
    : (await call<Pool>("POST", `${base}/pools`, poolBody)).id;
}

/** Every domain to the main cluster, and to the other one when the main one does not answer. Safe to run again. */
export async function ensureTraffic(cf: CloudflareAccount, routes: Routes, request: Request = fetch): Promise<string[]> {
  const call = cloudflare(cf.token, request);
  const main = await ensurePool(call, cf.account, routes.main, routes.check);
  const standby = await ensurePool(call, cf.account, routes.standby, routes.check);
  const lines: string[] = [];
  for (const domain of routes.domains) {
    const zone = await zoneOf(call, domain);
    const body = {
      name: domain, description: "stardust", proxied: true, steering_policy: "off", session_affinity: "none",
      default_pools: [main], fallback_pool: standby,
    };
    const existing = (await call<Balancer[]>("GET", `/zones/${zone}/load_balancers`)).find((b) => b.name === domain);
    if (existing) await call("PUT", `/zones/${zone}/load_balancers/${existing.id}`, body);
    else await call("POST", `/zones/${zone}/load_balancers`, body);
    lines.push(`${domain}: to '${routes.main.cluster}', and to '${routes.standby.cluster}' when '${routes.main.cluster}' does not answer.`);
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
  const target = pools.find((p) => p.name === nameOf(to));
  if (!target) throw new SpecError(`Cloudflare has no pool for cluster '${to}': run apply of the cluster that stands by first.`);
  const lines: string[] = [];
  for (const domain of domains) {
    const zone = await zoneOf(call, domain);
    const existing = (await call<Balancer[]>("GET", `/zones/${zone}/load_balancers`)).find((b) => b.name === domain);
    if (!existing) throw new SpecError(`Cloudflare has no load balancer for ${domain}.`);
    await call("PATCH", `/zones/${zone}/load_balancers/${existing.id}`, { default_pools: [target.id], fallback_pool: target.id });
    lines.push(`${domain}: only to '${to}'.`);
  }
  const old = pools.find((p) => p.name === nameOf(from));
  if (old?.enabled) await call("PATCH", `${base}/pools/${old.id}`, { enabled: false });
  if (old) lines.push(`'${from}' is out of the load balancer: it receives no visitors even if it comes back.`);
  return lines;
}
