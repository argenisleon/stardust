import { SpecError, type Spec } from "../spec.js";
import type { Routes, Site } from "./routes.js";

/**
 * What sends the visitors of a main cluster and the one that stands by for it
 * (standby.ts) to whichever answers. Which one does it is a choice of the
 * spec (standby.traffic); the routes (routes.ts) are the same for all.
 */

export { routesOf } from "./routes.js";

/** Which balancer: the choices of standby.traffic in the spec. */
export type TrafficChoice = NonNullable<NonNullable<Spec["standby"]>["traffic"]>;

export interface Traffic {
  /** Every domain to the main cluster, and to the other one when it does not answer. Safe to run again. */
  ensure(routes: Routes): Promise<string[]>;
  /** After a failover: every domain only to `to`, and `from` out, so it receives nobody if it comes back. */
  switch(domains: string[], to: Site, from: string): Promise<string[]>;
}

export interface TrafficOptions {
  env?: Record<string, string | undefined>;
  request?: typeof fetch;
  /** The folder of the cluster's spec, which the paths to the witnesses' specs start from. */
  baseDir?: string;
}

/** The balancer the spec chose, with its settings from the environment. */
export async function trafficFor(choice: TrafficChoice, opts: TrafficOptions = {}): Promise<Traffic> {
  const env = opts.env ?? process.env;
  const request = opts.request ?? fetch;
  if (choice === "cloudflare") {
    const { cloudflareAccount } = await import("../cloudflare.js");
    const { cloudflareTraffic } = await import("./cloudflare.js");
    return cloudflareTraffic(cloudflareAccount(env), request);
  }
  const { readFile } = await import("node:fs/promises");
  const path = await import("node:path");
  const { parseWitness } = await import("../witness/spec.js");
  const { witnessEndpoint } = await import("../witness/index.js");
  const { witnessTraffic } = await import("./witness.js");
  const password = env.STARDUST_BACKUP_PASSWORD?.trim();
  if (!password) throw new SpecError("DNS on the witnesses needs STARDUST_BACKUP_PASSWORD: their admin key comes from it.");
  const targets = await Promise.all(choice.witness.map(async (file) => {
    const w = parseWitness(await readFile(path.resolve(opts.baseDir ?? ".", file), "utf8"));
    return { w, file, endpoint: await witnessEndpoint(w) };
  }));
  return witnessTraffic(targets, password, request);
}
