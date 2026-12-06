/**
 * The monitor: something outside the clusters that they report to, and that
 * sends an email when one reports a problem or goes silent. Where it runs is
 * a choice; what the clusters run (check.ts) and the rules of the alerts
 * (decide.ts) are the same for all of them.
 */

export { installCheck, removeCheck } from "./check.js";

/** Where the monitor runs. */
export type MonitorKind = "cloudflare";

export interface Monitor {
  /** What deploy would do, for the run without --yes. */
  plan(): string[];
  /** The address the clusters report to, once deployed. */
  url(): Promise<string>;
  /** Creates or updates the monitor; returns its address. Safe to run again. */
  deploy(password: string): Promise<string>;
}

/** The monitor of that kind, with its settings from the environment. */
export async function monitorFor(kind: MonitorKind, env: Record<string, string | undefined> = process.env, request: typeof fetch = fetch): Promise<Monitor> {
  switch (kind) {
    case "cloudflare": {
      const { cloudflareMonitor, monitorConfig } = await import("./cloudflare.js");
      return cloudflareMonitor(monitorConfig(env), request);
    }
  }
}
