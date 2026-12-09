import { cloudflareAccount } from "../cloudflare.js";
import { SpecError, type Spec } from "../spec.js";
import { releaseTraffic, type Release } from "./cloudflare.js";

/**
 * destroy of a cluster with Cloudflare in front (standby or pair with
 * `traffic: cloudflare`): it leaves the balancers before its machines go, or
 * the domains would keep being sent to addresses that no longer answer, and
 * Cloudflare would keep charging for them.
 */

export interface ReleaseOptions {
  /** Without it, only says what it would do: for destroy_plan. */
  apply: boolean;
  addresses: () => Promise<Record<string, string>>;
  deployed: Release["deployed"];
  env?: Record<string, string | undefined>;
  request?: typeof fetch;
}

/** Lines to show, empty when the cluster has no Cloudflare in front. */
export async function releaseCloudflare(spec: Spec, o: ReleaseOptions): Promise<string[]> {
  if ((spec.standby ?? spec.pair)?.traffic !== "cloudflare") return [];
  let cf;
  try {
    cf = cloudflareAccount(o.env);
  } catch (err) {
    throw new SpecError(`destroy first takes '${spec.name}' out of Cloudflare's load balancers, and ${(err as Error).message} Enter them with credentials for this spec. Nothing was changed.`);
  }
  // Without them the pools of the old name are still told apart by the cluster's name alone.
  const addresses = Object.values(await o.addresses().catch(() => ({})));
  const lines = await releaseTraffic(cf, spec.name, { addresses, deployed: o.deployed, apply: o.apply }, o.request);
  if (!lines.length) return [];
  return [o.apply ? "Cloudflare:" : "Before the machines, in Cloudflare:", ...lines.map((l) => `  - ${l}`)];
}
