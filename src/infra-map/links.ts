import path from "node:path";
import type { Cache } from "../cache/spec.js";
import { domainsOf, type Spec } from "../spec.js";
import type { Witness } from "../witness/spec.js";
import { refOf } from "./collect.js";
import { anchorKey, anchorOf, cloudOf, loadedAt, nameAt, trafficFromOther, type Ctx, type External } from "./context.js";
import { shortList } from "./graph.js";

/** The witnesses, caches and specs that could not be read, and the edges between clusters and them. */

export function addWitness(ctx: Ctx, w: Witness, file: string): void {
  const keeps = [
    ...(w.telemetry ? ["metrics", ...(w.telemetry.logs === false ? [] : ["logs"])] : []),
    ...(w.dns ? [`DNS ${w.dns.zone}`] : []),
  ];
  ctx.g.node(`witness/${w.name}`, {
    kind: "witness", parent: cloudOf(ctx.g, w.provider),
    lines: [`Witness ${w.name}`, w.region, ...(keeps.length ? [keeps.join(" · ")] : ["alerts"])],
    attributes: {
      name: w.name, provider: w.provider, region: w.region, file,
      ...(w.telemetry ? { telemetry: { disk: w.telemetry.disk, retention: w.telemetry.retention, logs: w.telemetry.logs !== false } } : {}),
      ...(w.dns ? { dns: w.dns } : {}),
    },
  });
}

export function addCache(ctx: Ctx, c: Cache, file: string): void {
  const keeps = [`Talos ${c.talosVersions.join(", ")}`, ...(c.registry ? [`registry ${c.registry.disk} GiB`] : [])];
  ctx.g.node(`cache/${c.name}`, {
    kind: "cache", parent: cloudOf(ctx.g, c.provider), lines: [`Cache ${c.name}`, c.regions.join(", "), keeps.join(" · ")],
    attributes: { name: c.name, provider: c.provider, regions: c.regions, talosVersions: c.talosVersions, ...(c.registry ? { registry: c.registry } : {}), file },
  });
}

export function addMissing(ctx: Ctx, file: string, reason: string): void {
  ctx.g.node(`missing/${path.basename(file)}`, { kind: "missing", lines: [path.basename(file), "could not be read"], attributes: { file, reason } });
  ctx.g.warnings.push(`${file} could not be read: ${reason}`);
}

const visitors = (ctx: Ctx): string => ctx.g.node("visitors", { kind: "visitors", lines: ["Visitors"], attributes: {} });

/** Where visitors enter a cluster: its load balancers, or its machines when it has none. */
function entriesOf(ctx: Ctx, file: string): string[] {
  const l = loadedAt(ctx, file);
  if (l.kind !== "cluster") return [anchorOf(ctx, file)];
  const lbs = ctx.g.nodes.filter((n) => n.kind === "lb" && n.parent === ctx.g.id(`cluster/${l.spec.name}`)).map((n) => n.id);
  return lbs.length ? lbs : [anchorOf(ctx, file)];
}

const domainsIn = (spec: Spec): string[] => (spec.apps ?? []).flatMap((a) => domainsOf(a));

/** The witnesses that answer the DNS of a traffic section; none for Cloudflare. */
const dnsWitnesses = (spec: Spec): string[] => {
  const traffic = spec.pair?.traffic ?? spec.standby?.traffic;
  return traffic === "cloudflare" || !traffic ? [] : traffic.witness;
};

/** The node of the traffic of two clusters, Cloudflare's or the witnesses' DNS. */
function trafficNode(ctx: Ctx, names: string[], domains: string[], byWitness: boolean): string {
  const by = byWitness ? { title: "DNS of the witnesses", kind: "witness" } : { title: "Cloudflare load balancer", kind: "cloudflare" };
  const node = { kind: "traffic" as const, lines: [by.title, shortList(domains)], attributes: { by: by.kind, clusters: names, domains } };
  return ctx.g.node(`traffic/${names.join("+")}`, byWitness ? node : { ...node, parent: cloudOf(ctx.g, "cloudflare") });
}

/** The traffic of a pair or standby: Cloudflare, or the DNS of witnesses, in front of both clusters. */
function addTraffic(ctx: Ctx, file: string, spec: Spec): void {
  const other = refOf(file, spec.pair?.with ?? spec.standby!.of);
  const domains = domainsIn(spec);
  const witnesses = dnsWitnesses(spec);
  const id = trafficNode(ctx, [spec.name, nameAt(ctx, other)].sort(), domains, witnesses.length > 0);
  const { g } = ctx;
  g.edge({ from: visitors(ctx), to: id, kind: "visit", label: shortList(domains) });
  for (const e of [...entriesOf(ctx, file), ...entriesOf(ctx, other)]) g.edge({ from: id, to: e, kind: "traffic" });
  for (const w of witnesses) g.edge({ from: anchorOf(ctx, refOf(file, w)), to: id, kind: "dns", label: "answers DNS", dashed: true });
}

function addVisitors(ctx: Ctx, file: string, spec: Spec): void {
  const domains = domainsIn(spec);
  if (!domains.length) return;
  if (spec.pair?.traffic ?? spec.standby?.traffic) return addTraffic(ctx, file, spec);
  // The main cluster of a standby that sends the visitors: they reach it through that traffic.
  if (trafficFromOther(ctx, file)) return;
  for (const e of entriesOf(ctx, file)) ctx.g.edge({ from: visitors(ctx), to: e, kind: "visit", label: shortList(domains) });
}

/** The databases a pair or standby copies, in words. */
const copies = (dbs: string[], none: string) => (dbs.length ? `copies ${dbs.join(", ")}` : none);

function addPairLink(ctx: Ctx, file: string, spec: Spec): void {
  const other = refOf(file, spec.pair!.with);
  const [me, them] = [anchorOf(ctx, file), anchorOf(ctx, other)];
  const role = ctx.live?.[spec.name]?.role;
  const label = copies(spec.pair!.databases, "apps only");
  // Drawn once, from the main cluster when it is known, from the first spec otherwise.
  if (role === "main") ctx.g.edge({ from: me, to: them, kind: "replication", label, dashed: true });
  else if (role === "standby") ctx.g.edge({ from: them, to: me, kind: "replication", label, dashed: true });
  else if (role === undefined && !ctx.g.edges.some((e) => e.kind === "replication" && e.from === them && e.to === me)) ctx.g.edge({ from: me, to: them, kind: "replication", label: `pair · ${label}`, dashed: true, both: true });
}

function addStandbyLink(ctx: Ctx, file: string, spec: Spec): void {
  const standby = spec.standby!;
  const main = anchorOf(ctx, refOf(file, standby.of));
  const label = standby.cold ? `backups${standby.databases.length ? ` of ${standby.databases.join(", ")}` : ""}, restored on activation` : copies(standby.databases, "stands by");
  ctx.g.edge({ from: main, to: anchorOf(ctx, file), kind: "replication", label, dashed: true });
}

/** Whether the witness keeps the logs a cluster sends: a witness spec that could not be read is taken as keeping them. */
function keepsLogs(ctx: Ctx, file: string): boolean {
  const w = loadedAt(ctx, file);
  if (w.kind !== "witness") return true;
  return !!w.witness.telemetry && w.witness.telemetry.logs !== false;
}

function addTelemetry(ctx: Ctx, me: string, file: string, spec: Spec): void {
  const telemetry = spec.platform?.telemetry;
  if (!telemetry) return;
  const witness = refOf(file, telemetry.witness);
  const logs = telemetry.logs && keepsLogs(ctx, witness);
  ctx.g.edge({ from: me, to: anchorOf(ctx, witness), kind: "telemetry", label: logs ? "metrics · logs" : "metrics", dashed: true });
}

function addMonitor(ctx: Ctx, me: string, file: string, spec: Spec): void {
  const monitor = spec.monitor;
  if (!monitor) return;
  const to = monitor === "cloudflare"
    ? ctx.g.node("monitor/cloudflare", { kind: "monitor", parent: cloudOf(ctx.g, "cloudflare"), lines: ["Cloudflare monitor"], attributes: { by: "cloudflare" } })
    : anchorOf(ctx, refOf(file, monitor.witness));
  ctx.g.edge({ from: me, to, kind: "monitor", label: "replica reports" });
}

function addCacheImage(ctx: Ctx, me: string, file: string, spec: Spec): void {
  if (!spec.cache) return;
  const cache = refOf(file, spec.cache);
  const c = loadedAt(ctx, cache);
  const registry = c.kind === "cache" && !!c.cache.registry;
  ctx.g.edge({ from: anchorOf(ctx, cache), to: me, kind: "image", label: registry ? "Talos image · app images" : "Talos image", dashed: true });
}

function addReports(ctx: Ctx, file: string, spec: Spec): void {
  const me = ctx.g.id(anchorKey(loadedAt(ctx, file)));
  addTelemetry(ctx, me, file, spec);
  addMonitor(ctx, me, file, spec);
  addCacheImage(ctx, me, file, spec);
}

/** Every edge of a cluster with what is outside it. */
export function addClusterLinks(ctx: Ctx, file: string, spec: Spec): void {
  addVisitors(ctx, file, spec);
  if (spec.pair) addPairLink(ctx, file, spec);
  if (spec.standby) addStandbyLink(ctx, file, spec);
  addReports(ctx, file, spec);
}

/** What the call named outside stardust, linked from the apps it lists, or from every cluster. */
export function addExternal(ctx: Ctx, ext: External): void {
  const { g } = ctx;
  const id = g.node(`external/${ext.name}`, { kind: "external", parent: cloudOf(g, "outside"), lines: [ext.name, ...(ext.note ? [ext.note] : [])], attributes: { name: ext.name, ...(ext.note ? { note: ext.note } : {}), ...(ext.apps ? { apps: ext.apps } : {}) } });
  const users = ext.apps
    ? g.nodes.filter((n) => n.kind === "app" && ext.apps!.includes(String(n.attributes.name)))
    : g.nodes.filter((n) => n.kind === "machines");
  if (ext.apps && !users.length) g.warnings.push(`'${ext.name}' names apps that no cluster of the map has: ${ext.apps.join(", ")}.`);
  for (const u of users) g.edge({ from: u.id, to: id, kind: "uses" });
}
