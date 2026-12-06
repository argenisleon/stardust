import type { Spec } from "../spec.js";
import type { Routes } from "./routes.js";

/**
 * What sends the visitors of a main cluster and the one that stands by for it
 * (standby.ts) to whichever answers. Which one does it is a choice of the
 * spec (standby.traffic); the routes (routes.ts) are the same for all.
 */

export { routesOf } from "./routes.js";

/** Which balancer: the choices of standby.traffic in the spec. */
export type TrafficKind = NonNullable<NonNullable<Spec["standby"]>["traffic"]>;

export interface Traffic {
  /** Every domain to the main cluster, and to the other one when it does not answer. Safe to run again. */
  ensure(routes: Routes): Promise<string[]>;
  /** After a failover: every domain only to `to`, and `from` out, so it receives nobody if it comes back. */
  switch(domains: string[], to: string, from: string): Promise<string[]>;
}

/** The balancer of that kind, with its settings from the environment. */
export async function trafficFor(kind: TrafficKind, env: Record<string, string | undefined> = process.env, request: typeof fetch = fetch): Promise<Traffic> {
  switch (kind) {
    case "cloudflare": {
      const { cloudflareAccount } = await import("../cloudflare.js");
      const { cloudflareTraffic } = await import("./cloudflare.js");
      return cloudflareTraffic(cloudflareAccount(env), request);
    }
  }
}
