import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Spec } from "../spec.js";
import type { Endpoint } from "./check.js";

/**
 * The monitor: something outside the clusters that they report to, and that
 * sends an alert when one reports a problem or goes silent. Where it runs is
 * a choice of the cluster's spec (`monitor`): Cloudflare (cloudflare.ts) or
 * a witness machine on a third provider (witness.ts). What the clusters run
 * (check.ts) and the rules of the alerts (decide.ts) are the same for all.
 */

export { installCheck, removeCheck } from "./check.js";

/** The `monitor` of a cluster's spec; without it, Cloudflare. */
export type MonitorChoice = NonNullable<Spec["monitor"]>;

export interface Monitor {
  /** What deploy would do, for the run without --yes. */
  plan(): string[];
  /** Where the clusters report, once it exists. */
  endpoint(): Promise<Endpoint>;
  /** Makes sure it exists and takes this key; returns where the clusters report. Safe to run again. */
  deploy(password: string): Promise<Endpoint>;
}

export interface MonitorOptions {
  env?: Record<string, string | undefined>;
  request?: typeof fetch;
  /** The folder of the cluster's spec, which the path to a witness's spec starts from. */
  baseDir?: string;
}

/** The monitor the spec chose, with its settings from the environment. */
export async function monitorFor(choice: MonitorChoice = "cloudflare", opts: MonitorOptions = {}): Promise<Monitor> {
  const request = opts.request ?? fetch;
  if (choice === "cloudflare") {
    const { cloudflareMonitor, monitorConfig } = await import("./cloudflare.js");
    return cloudflareMonitor(monitorConfig(opts.env ?? process.env), request);
  }
  const { parseWitness } = await import("../witness/spec.js");
  const { witnessMonitor } = await import("./witness.js");
  const file = path.resolve(opts.baseDir ?? ".", choice.witness);
  return witnessMonitor(parseWitness(await readFile(file, "utf8")), choice.witness, request);
}
