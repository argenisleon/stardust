import { ARMOR_RANGES_PER_RULE, CATALOG, instanceFor, nodeExtrasMonthly, nodeMonthly } from "./catalog.js";
import { diskOf } from "./disks.js";
import { expandLbs, type Lb, type Provider, type Spec } from "./spec.js";
import { TELEMETRY_MACHINES, telemetryDisk } from "./witness/spec.js";

const instances = (n: number): string => (n === 1 ? "1 instance" : `${n} instances`);

/** What restricting who reaches an API load balancer costs, where the provider bills it apart (Cloud Armor). */
function accessPolicyCost(lb: Lb, addresses: number): { item: string; provider: Provider; monthly: number }[] {
  const filter = CATALOG.providers[lb.provider].apiFilter;
  if (!filter || lb.kind !== "api") return [];
  const rules = Math.ceil(addresses / ARMOR_RANGES_PER_RULE) + 1;
  return [{ item: `access policy of ${lb.name} (${rules} rules)`, provider: lb.provider, monthly: filter.monthlyPolicy + rules * filter.monthlyRule }];
}

/** A load balancer and, where it has one, its access policy. */
const balancerCosts = (lb: Lb, addresses: number) => [
  { item: `load balancer ${lb.name}`, provider: lb.provider, monthly: CATALOG.providers[lb.provider].loadBalancer.monthly },
  ...accessPolicyCost(lb, addresses),
];

export interface CostLine {
  item: string;
  provider: Provider;
  quantity: number;
  unitMonthly: number;
  monthly: number;
  currency: string;
}

export interface Estimate {
  asOf: string;
  lines: CostLine[];
  /** Monthly total per currency; providers bill in different currencies. */
  totals: Record<string, number>;
  /** Autoscaled pools: what the whole cluster costs at their minimum and maximum size. */
  range?: { min: number; max: number; currency: string };
  /** What is left out because it is described in another spec. */
  notes?: string[];
}

const round = (n: number) => Math.round(n * 100) / 100;
/** A GiB of the disks of the platform, per month, where the spec is (disks.ts); DigitalOcean's when it has none yet. */
const diskGibMonthly = (spec: Spec): number => diskOf(spec.provider, spec.region)?.monthlyPerGib ?? 0.1;

type AddCost = (item: string, provider: Provider, quantity: number, unitMonthly: number) => void;

/** The disks of the databases, Redis and Convex of the platform; their backups are billed apart. */
function platformDiskCosts(spec: Spec, perGib: number, add: AddCost): void {
  const p = spec.platform;
  if (!p) return;
  for (const db of p.mysql) add(`disk of MySQL '${db.name}', GiB`, spec.provider, db.size, perGib);
  for (const db of p.postgres) add(`disks of PostgreSQL '${db.name}' (${instances(db.instances)}), GiB`, spec.provider, db.size * db.instances, perGib);
  for (const r of p.redis) add(`disk of Redis '${r.name}', GiB`, spec.provider, r.size, perGib);
  for (const c of p.convex) add(`disk of Convex '${c.name}', GiB`, spec.provider, c.storage, perGib);
}

export function estimate(spec: Spec): Estimate {
  const DISK_GIB_MONTHLY = diskGibMonthly(spec);
  const lines: CostLine[] = [];
  const add = (item: string, provider: Provider, quantity: number, unitMonthly: number) => {
    if (quantity === 0) return;
    lines.push({
      item, provider, quantity, unitMonthly,
      monthly: round(quantity * unitMonthly),
      currency: CATALOG.providers[provider].currency,
    });
  };

  const groups = [{ name: "control plane", ...spec.controlPlane }, ...spec.pools.map((p) => ({ ...p, name: `pool ${p.name}${p.autoscale ? " (initial size)" : ""}` }))];
  for (const group of groups) {
    const instance = instanceFor(spec.provider, group.size);
    add(`${group.name} (${group.size}: ${instance.type}, ${instance.vcpu} vCPU / ${instance.ramGb} GB)`, spec.provider, group.count, nodeMonthly(spec.provider, group.size, spec.region));
  }
  const nodeCount = groups.reduce((sum, g) => sum + g.count, 0);
  for (const extra of CATALOG.providers[spec.provider].perNode ?? []) add(`${extra.item}, one per node`, spec.provider, nodeCount, extra.monthly);
  for (const l of expandLbs(spec).flatMap((lb) => balancerCosts(lb, spec.adminCidrs.length + nodeCount))) add(l.item, l.provider, 1, l.monthly);
  platformDiskCosts(spec, DISK_GIB_MONTHLY, add);

  const totals: Record<string, number> = {};
  for (const line of lines) totals[line.currency] = round((totals[line.currency] ?? 0) + line.monthly);
  const scaled = spec.pools.filter((p) => p.autoscale);
  if (scaled.length === 0) return withNotes({ asOf: CATALOG.asOf, lines, totals }, spec);
  const currency = CATALOG.providers[spec.provider].currency;
  const delta = (pick: (p: (typeof scaled)[number]) => number) =>
    scaled.reduce((sum, p) => sum + (pick(p) - p.count) * (nodeMonthly(spec.provider, p.size, spec.region) + nodeExtrasMonthly(spec.provider)), 0);
  const total = totals[currency] ?? 0;
  return withNotes({
    asOf: CATALOG.asOf, lines, totals,
    range: { min: round(total + delta((p) => p.autoscale!.min)), max: round(total + delta((p) => p.autoscale!.max)), currency },
  }, spec);
}

/** What the estimate leaves out: a standby's copies, described in the main cluster's spec, and the witness telemetry is kept on. */
function standbyNote(spec: Spec): string | undefined {
  if (spec.standby?.cold) return `A cold standby: nothing of this exists, and nothing is paid, until it is activated. This is what it costs from then on${spec.standby.databases.length ? `, plus the disks of ${spec.standby.databases.join(", ")}, as many GiB as in the spec of the main cluster (${spec.standby.of}), at ${diskGibMonthly(spec).toFixed(3).replace(/0$/, "")} per GiB a month` : ""}. While it waits, only the bucket of the main cluster's backups is paid, which the main cluster pays anyway.`;
  if (!spec.standby?.databases.length) return undefined;
  return `Not included: the disks of the copies of ${spec.standby.databases.join(", ")}, as many GiB as in the spec of the main cluster (${spec.standby.of}), at ${diskGibMonthly(spec).toFixed(3).replace(/0$/, "")} per GiB a month.`;
}

/** The bucket is chosen with the credentials, not in the spec: both prices, as spaces_setup and cloudflare_setup say them. */
function backupsNote(spec: Spec): string | undefined {
  const backedUp = [...(spec.platform?.mysql ?? []), ...(spec.platform?.postgres ?? [])].map((d) => d.name);
  if (!backedUp.length || spec.standby) return undefined;
  return `Not included: the bucket of the backups of ${backedUp.join(", ")}. DigitalOcean Spaces: 5 USD a month per account, 250 GiB included (nothing more if the account already pays for Spaces). Cloudflare R2: free up to 10 GB, then 0.015 USD per GB a month.`;
}

function telemetryNote(spec: Spec): string | undefined {
  if (!spec.platform?.telemetry) return undefined;
  // DigitalOcean's, as an example: the witness's spec, which says its provider, is not read here.
  const { monthly } = TELEMETRY_MACHINES.digitalocean;
  const volumeGiB = telemetryDisk({ provider: "digitalocean", region: spec.region }).monthlyPerGib;
  return `Not included: the witness that keeps the metrics (${spec.platform.telemetry.witness}), on DigitalOcean about ${monthly.toFixed(2)} USD a month plus ${volumeGiB.toFixed(2)} USD per GiB of its volume (20 GiB: ${(monthly + 20 * volumeGiB).toFixed(2)}), shared by every cluster that sends to it; witness_plan gives its cost on its provider. In the cluster, telemetry takes about 100m of CPU and 300 MiB of memory, and for the logs Vector on each node asks 20m and 64 MiB (up to 256 MiB) and keeps up to 512 MiB of its disk while the witness does not answer.`;
}

function withNotes(e: Estimate, spec: Spec): Estimate {
  const notes = [standbyNote(spec), backupsNote(spec), telemetryNote(spec)].filter((n): n is string => Boolean(n));
  if (notes.length) e.notes = notes;
  return e;
}

export function formatEstimate(e: Estimate): string {
  const rows = e.lines.map((l) => `| ${l.item} | ${CATALOG.providers[l.provider].label} | ${l.quantity} | ${l.unitMonthly.toFixed(2)} | ${l.monthly.toFixed(2)} ${l.currency} |`);
  const totals = Object.entries(e.totals).map(([c, v]) => `${v.toFixed(2)} ${c}`).join(" + ") || "0";
  return [
    "| Item | Provider | Qty | Unit / month | Monthly |",
    "|---|---|---|---|---|",
    ...rows,
    "",
    `Estimated total: ${totals} per month (list prices as of ${e.asOf}; traffic, disks outside the platform section, backup storage and taxes not included).`,
    ...(e.notes ?? []),
    ...(e.range ? [`With autoscaling the cluster costs between ${e.range.min.toFixed(2)} and ${e.range.max.toFixed(2)} ${e.range.currency} per month, depending on load.`] : []),
  ].join("\n");
}
