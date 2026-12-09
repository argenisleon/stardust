import { createHash } from "node:crypto";
import YAML from "yaml";
import { z } from "zod";
import { CATALOG } from "../catalog.js";
import { diskOf } from "../disks.js";
import { pingKey } from "../monitor/check.js";
import { Ipv4Cidr, Name, requiredError, SpecError } from "../spec.js";

/**
 * The witness: a small machine in a provider where neither cluster is, which
 * the clusters report to and which sends the alerts (docs/witness.md). Its spec
 * is a file of its own, because every cluster that reports to it points to it:
 *
 *   witness:
 *     name: testigo
 *     provider: hetzner
 *     region: fsn1
 */

const WITNESS_PROVIDERS = ["hetzner", "vultr", "digitalocean", "gcp"] as const;
export type WitnessProvider = (typeof WITNESS_PROVIDERS)[number];

const HostName = z.string().max(253).regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/, "must be a host name such as apps.example.com");

const WitnessSchema = z.strictObject({
  witness: z.strictObject({
    name: Name,
    provider: z.enum(WITNESS_PROVIDERS),
    region: z.string().min(1),
    /**
     * Where the witness is managed from (this computer's addresses). Only vultr_setup uses them: a new
     * Vultr user allows no address, so they go in the Access Control of the witness's user.
     */
    adminCidrs: z.array(Ipv4Cidr).min(1).optional(),
    /**
     * Answers the DNS of a zone delegated to it, for the traffic of standby
     * clusters (traffic/witness.ts): `zone` holds the domains of the apps;
     * `nameserver` is the host name, outside the zone, that points to the witness.
     */
    dns: z.strictObject({ zone: HostName, nameserver: HostName }).optional(),
    /**
     * Keeps the metrics of the clusters that send them (platform.telemetry of
     * their specs) and shows them in Grafana (telemetry.ts): `disk` GiB of a
     * volume of their own, kept `retention` days. `alerts` tells by the
     * witness's channels when a node, volume, database or pod is in trouble
     * (alerts.ts), with these thresholds.
     */
    telemetry: z.strictObject({
      disk: z.number().int().min(10).max(1000).default(20),
      retention: z.number().int().min(7).max(3650).default(30),
      /**
       * The logs of every pod, kept by VictoriaLogs on the same volume (telemetry.ts) `retention` days,
       * and never more than half of it; false keeps none.
       */
      logs: z.union([z.literal(false), z.strictObject({ retention: z.number().int().min(1).max(3650).default(14) })]).prefault({}),
      alerts: z.strictObject({
        enabled: z.boolean().default(true),
        diskPercent: z.number().int().min(50).max(99).default(85),
        memoryPercent: z.number().int().min(50).max(99).default(90),
        restarts: z.number().int().min(1).max(100).default(3),
        /** Off unless given: an app that logs more than `perMinute` error lines a minute for `minutes` in a row. */
        logErrors: z.strictObject({
          perMinute: z.number().int().min(1).max(100000).default(100),
          minutes: z.number().int().min(1).max(60).default(5),
        }).optional(),
      }).prefault({}),
    }).optional(),
  }).superRefine(witnessChecks),
});

export type Witness = z.infer<typeof WitnessSchema>["witness"];

/**
 * What depends on the provider: Google Cloud only in the regions of the catalog (the zone comes from them),
 * and telemetry where its volume is supported: not yet on Hetzner (machines.ts makes no volume there); on Vultr,
 * HDD volumes start at 40 GiB.
 */
function witnessChecks(w: { provider: WitnessProvider; region: string; telemetry?: { disk: number; logs: unknown; alerts: { logErrors?: unknown } } }, ctx: z.RefinementCtx): void {
  const regions = CATALOG.providers.gcp.regions;
  if (w.provider === "gcp" && !regions.includes(w.region)) {
    ctx.addIssue({ code: "custom", path: ["region"], message: `on Google Cloud, one of ${regions.join(", ")}` });
  }
  if (!w.telemetry) return;
  if (w.provider === "hetzner") {
    ctx.addIssue({ code: "custom", path: ["telemetry"], message: "telemetry is not available on a Hetzner witness yet: stardust makes its volume only on DigitalOcean, Vultr and Google Cloud. Put this witness on one of them." });
    return;
  }
  if (w.telemetry.logs === false && w.telemetry.alerts.logErrors) {
    ctx.addIssue({ code: "custom", path: ["telemetry", "alerts", "logErrors"], message: "alerts on error lines need the logs: take out logs: false, or this alert" });
  }
  const min = telemetryDisk(w).minGib;
  if (w.telemetry.disk < min) ctx.addIssue({ code: "custom", path: ["telemetry", "disk"], message: `at least ${min} GiB in ${w.provider} ${w.region}: its smallest volume there` });
}

/** The smallest machine of each provider, and what keeps its address when it is replaced. With telemetry, the machine of TELEMETRY_MACHINES. */
export const WITNESS_MACHINES: Record<WitnessProvider, { type: string; monthly: number; ipMonthly: number; ipNote: string }> = {
  hetzner: { type: "cx23", monthly: CATALOG.providers.hetzner.sizes.small.monthly, ipMonthly: 0.5, ipNote: "primary IPv4" },
  vultr: { type: "vc2-1c-1gb", monthly: 5, ipMonthly: 3, ipNote: "reserved IPv4" },
  digitalocean: { type: "s-1vcpu-1gb", monthly: 6, ipMonthly: 0, ipNote: "reserved IPv4, free while assigned" },
  // List prices in us-central1: 2 shared vCPUs and 2 GB, and a static address in use. Its boot disk is GCP_BOOT_DISK.
  gcp: { type: "e2-small", monthly: 12.23, ipMonthly: 3.65, ipNote: "static IPv4 in use" },
};

/**
 * VictoriaMetrics and Grafana need 2 GB of memory. Hetzner is here for the type only: it keeps no telemetry
 * (witnessChecks). On Google Cloud, e2-medium: a whole vCPU, as DigitalOcean's, and 4 GB.
 */
export const TELEMETRY_MACHINES: Record<WitnessProvider, { type: string; monthly: number }> = {
  hetzner: WITNESS_MACHINES.hetzner,
  vultr: { type: "vc2-1c-2gb", monthly: 10 },
  digitalocean: { type: "s-1vcpu-2gb", monthly: 12 },
  gcp: { type: "e2-medium", monthly: 24.46 },
};

/** The boot disk of a witness on Google Cloud, billed apart from the machine (balanced persistent disk). */
export const GCP_BOOT_DISK = { gib: 10, monthlyPerGib: 0.1 };

/**
 * The volume of the metrics in the witness's region: its smallest size and its price per GiB a month.
 * On Vultr, NVMe ("high_perf") where the region has it, else HDD ("storage_opt"), as the volumes of clusters.
 */
export function telemetryDisk(w: { provider: WitnessProvider; region: string }): { minGib: number; monthlyPerGib: number; vultrType?: "high_perf" | "storage_opt" } {
  // Hetzner keeps no telemetry; its list price anyway, so no cost reads as free.
  if (w.provider === "hetzner") return { minGib: 10, monthlyPerGib: 0.044 };
  const disk = diskOf(w.provider, w.region)!;
  if (w.provider !== "vultr") return { minGib: 10, monthlyPerGib: disk.monthlyPerGib };
  return disk.type === "nvme" ? { minGib: 10, monthlyPerGib: disk.monthlyPerGib, vultrType: "high_perf" } : { minGib: disk.minGib, monthlyPerGib: disk.monthlyPerGib, vultrType: "storage_opt" };
}

export function parseWitness(text: string): Witness {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (err) {
    throw new SpecError(`The witness spec is not valid YAML: ${(err as Error).message}`);
  }
  const result = WitnessSchema.safeParse(raw, { error: requiredError });
  if (!result.success) {
    const lines = result.error.issues.map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new SpecError(`Invalid witness spec:\n${lines.join("\n")}`);
  }
  return result.data.witness;
}

export const WITNESS_ENV = {
  password: "STARDUST_BACKUP_PASSWORD",
  from: "STARDUST_MONITOR_FROM",
  to: "STARDUST_MONITOR_TO",
  smtp: "STARDUST_SMTP_URL",
  ntfy: "STARDUST_NTFY_URL",
} as const;

/** The key of the witness's own PowerDNS API: from the backup password, so a plan again does not change it. */
const pdnsKey = (password: string): string => createHash("sha256").update(`stardust-pdns:${password}`).digest("hex");

/**
 * The keys of telemetry, from the backup password as the others: `ingest`
 * lets a cluster send its metrics and nothing else; `view` reads them and
 * opens Grafana, and only stardust has it.
 */
export const telemetryKeys = (password: string): { ingest: string; view: string } => ({
  ingest: createHash("sha256").update(`stardust-telemetry-ingest:${password}`).digest("hex"),
  view: createHash("sha256").update(`stardust-telemetry-view:${password}`).digest("hex"),
});

/** The key that changes the witness's zone: stardust has it, the clusters (which have only pingKey's) do not. */
export const adminKey = (password: string): string => createHash("sha256").update(`stardust-admin:${password}`).digest("hex");

const EMAIL = /^[^@\s]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

/**
 * What the witness's server reads from its environment, as the lines of a
 * systemd EnvironmentFile. Comes from the environment of whoever runs
 * stardust: the clusters' key from the backup password, and the channels of
 * the alerts, email over SMTP and/or ntfy.
 */
type Get = (k: keyof typeof WITNESS_ENV) => string;

/** Email over SMTP, when it is given: its settings and how the channel reads. */
function smtpChannel(get: Get): { values: Record<string, string>; channel: string } | undefined {
  const smtp = get("smtp");
  if (!smtp) return undefined;
  let url: URL;
  try {
    url = new URL(smtp);
  } catch {
    throw new SpecError(`${WITNESS_ENV.smtp} is a URL: smtps://user:password@host:465 (with the user and password URL-encoded).`);
  }
  if (url.protocol !== "smtps:" || !url.username || !url.password) {
    throw new SpecError(`${WITNESS_ENV.smtp} must be smtps://user:password@host:465: SMTP over TLS, with a user and password.`);
  }
  for (const k of ["from", "to"] as const) {
    if (!EMAIL.test(get(k))) throw new SpecError(`Email alerts need ${WITNESS_ENV[k]}, an email address.`);
  }
  return { values: { SMTP_URL: smtp, FROM: get("from"), TO: get("to") }, channel: `email from ${get("from")} to ${get("to")} through ${url.hostname}` };
}

function ntfyChannel(get: Get): { values: Record<string, string>; channel: string } | undefined {
  const ntfy = get("ntfy");
  if (!ntfy) return undefined;
  if (!/^https:\/\/[^/\s]+\/[A-Za-z0-9_-]{1,64}$/.test(ntfy)) throw new SpecError(`${WITNESS_ENV.ntfy} is the address of a topic, such as https://ntfy.sh/my-alerts.`);
  return { values: { NTFY_URL: ntfy }, channel: `ntfy ${ntfy}` };
}

export function witnessSettings(env: Record<string, string | undefined> = process.env, w?: Witness): { file: string; channels: string[] } {
  const get: Get = (k) => env[WITNESS_ENV[k]]?.trim() ?? "";
  const password = get("password");
  if (!password) throw new SpecError(`The witness needs ${WITNESS_ENV.password}: the clusters report with a key made from it.`);
  const given = [smtpChannel(get), ntfyChannel(get)].filter((c) => c !== undefined);
  if (!given.length) throw new SpecError(`The witness needs somewhere to send the alerts: ${WITNESS_ENV.smtp} (with ${WITNESS_ENV.from} and ${WITNESS_ENV.to}), ${WITNESS_ENV.ntfy}, or both.`);
  const keys = telemetryKeys(password);
  const values: Record<string, string> = {
    PING_KEY: pingKey(password), PORT: "443",
    ...(w?.dns ? { PDNS_API_KEY: pdnsKey(password), ADMIN_KEY: adminKey(password) } : {}),
    ...(w?.telemetry ? { INGEST_KEY: keys.ingest, VIEW_KEY: keys.view } : {}),
    ...(w?.telemetry?.logs ? { LOGS: "1" } : {}),
  };
  for (const c of given) Object.assign(values, c.values);
  const channels = given.map((c) => c.channel);
  for (const [k, v] of Object.entries(values)) {
    // Single quotes keep the value as it is in systemd's EnvironmentFile; they cannot hold one.
    if (/['\n\r]/.test(v)) throw new SpecError(`The value for ${k} cannot have a quote (') or a line break; URL-encode it (%27).`);
  }
  return { file: Object.entries(values).map(([k, v]) => `${k}='${v}'`).join("\n") + "\n", channels };
}
