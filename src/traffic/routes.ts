import { INGRESS } from "../ingress.js";
import { domainsOf, SpecError, type Spec } from "../spec.js";

/**
 * Where visitors of each domain go: the main cluster, and the one that stands
 * by for it (standby.ts). The same whichever balancer sends them.
 */

/** Where a cluster receives visitors. */
export interface Site {
  cluster: string;
  address: string;
}

export interface Routes {
  domains: string[];
  /** What the balancer asks each cluster to see that it works. */
  check: { host: string; path: string };
  /** The health check path of each domain's app. */
  paths: Record<string, string>;
  main: Site;
  standby: Site;
}

/** The load balancer of the pool that sends HTTPS to the cluster's ingress. */
export function siteOf(spec: Spec, addresses: Record<string, string>): Site {
  const pool = spec.pools.find((p) => p.loadBalancer?.ports.some((x) => x.listen === 443 && x.target === INGRESS.httpsPort) && p.count > 0);
  if (!pool) throw new SpecError(`Cluster '${spec.name}' has no pool load balancer that sends 443 to ${INGRESS.httpsPort}: the balancer would have nowhere to send its visitors.`);
  const address = addresses[pool.name];
  if (!address) throw new SpecError(`The address of the load balancer of pool '${pool.name}' of cluster '${spec.name}' is not known yet. Run plan and apply of that cluster.`);
  return { cluster: spec.name, address };
}

/** The domains the standby cluster serves, which the main one must serve too. */
export function routesOf(main: Spec, mainAddresses: Record<string, string>, standby: Spec, standbyAddresses: Record<string, string>): Routes {
  const apps = (standby.apps ?? []).filter((a) => domainsOf(a).length > 0);
  // Every domain of every app, not only the main one of each: all of them must follow a failover.
  const domains = apps.flatMap(domainsOf);
  const served = new Set((main.apps ?? []).flatMap(domainsOf));
  const missing = domains.filter((d) => !served.has(d));
  if (missing.length) throw new SpecError(`Cluster '${main.name}' has no app for ${missing.join(", ")}: both clusters must serve the same domains.`);
  const first = apps[0]!;
  return {
    domains,
    check: { host: domainsOf(first)[0]!, path: first.healthcheck ?? "/" },
    paths: Object.fromEntries(apps.flatMap((a) => domainsOf(a).map((d) => [d, a.healthcheck ?? "/"]))),
    main: siteOf(main, mainAddresses),
    standby: siteOf(standby, standbyAddresses),
  };
}
