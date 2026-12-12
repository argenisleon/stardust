import { instanceFor } from "../catalog.js";
import { domainsOf, expandLbs, type App, type Spec } from "../spec.js";
import { clusterAt, cloudOf, roleOf, type ClusterRole, type Ctx } from "./context.js";
import { refOf } from "./collect.js";
import { appCalls, outsideHosts } from "./env.js";
import { shortList } from "./graph.js";
import type { LiveCluster } from "./live.js";

/** A cluster as a subgraph: its machines, load balancers, apps and platform, and the edges inside it. */

const machinesLine = (name: string, count: number, size: string, range?: { min: number; max: number }) =>
  `${name}: ${count}× ${size}${range ? ` (${range.min}–${range.max})` : ""}`;

function liveNodes(live: LiveCluster | undefined, role: ClusterRole): string[] {
  if (live?.answers && live.nodes) return [`${live.nodes.ready}/${live.nodes.total} nodes Ready`];
  if (live?.deployed) return ["does not answer"];
  if (role.kind === "cold-standby") return ["not created until activated"];
  return live ? ["not deployed from here"] : [];
}

function addMachines(ctx: Ctx, spec: Spec, parent: string, role: ClusterRole): void {
  const live = ctx.live?.[spec.name];
  const cp = spec.controlPlane;
  const pools = spec.pools.map((p) => ({ name: p.name, count: p.count, size: p.size, type: instanceFor(spec.provider, p.size).type, ...(p.autoscale ? { autoscale: p.autoscale } : {}) }));
  ctx.g.node(`cluster/${spec.name}/machines`, {
    kind: "machines", parent,
    lines: [machinesLine("control plane", cp.count, cp.size), ...spec.pools.map((p) => machinesLine(p.name, p.count, p.size, p.autoscale)), ...liveNodes(live, role)],
    attributes: { controlPlane: { count: cp.count, size: cp.size, type: instanceFor(spec.provider, cp.size).type }, pools, ...(live?.nodes ? { nodesReady: live.nodes } : {}) },
  });
}

/** The load balancers of the pools, which take the visitors to the ingress (ports 30080 and 30443 of the nodes). */
function addLbs(ctx: Ctx, spec: Spec, parent: string): string[] {
  return expandLbs(spec).filter((l) => l.kind === "pool").map((lb) => {
    const ports = lb.ports.map((p) => (p.listen === p.target ? `${p.listen}` : `${p.listen}→${p.target}`));
    return ctx.g.node(`cluster/${spec.name}/lb/${lb.group}`, { kind: "lb", parent, lines: [`LB ${lb.group}`, `:${ports.join(", ")}`], attributes: { pool: lb.group, ports: lb.ports } });
  });
}

/** The tag of an image, or the start of its digest. */
const imageTag = (image: string): string | undefined => {
  const digest = /@sha256:([0-9a-f]{7})/.exec(image);
  if (digest) return `@${digest[1]}`;
  const tag = /:([^/:]+)$/.exec(image);
  return tag ? `:${tag[1]}` : undefined;
};

function replicasText(app: App): string {
  if (app.autoscale) return `${app.autoscale.min}–${app.autoscale.max} replicas`;
  const n = app.replicas ?? 2;
  return `${n} replica${n === 1 ? "" : "s"}`;
}

function stoppedLine(app: App, role: ClusterRole): string | undefined {
  if (app.port !== undefined || !role.stopsWorkers) return undefined;
  return role.stopsWorkers === "yes" ? "stopped while standby" : "stops on the standby";
}

function appLines(app: App, role: ClusterRole, live: { ready: number; want: number } | undefined): string[] {
  const tag = imageTag(app.image);
  const domains = domainsOf(app);
  return [
    app.name,
    `${replicasText(app)}${tag ? ` · ${tag}` : ""}`,
    ...(domains.length ? [shortList(domains)] : []),
    ...[stoppedLine(app, role)].filter((l): l is string => !!l),
    ...(live ? [`ready ${live.ready}/${live.want}`] : []),
  ];
}

type Ready = { ready: number; want: number };

/** What the JSON says of an app: what the spec gives, whether a standby stops it, and how many replicas are ready. */
function appAttributes(app: App, role: ClusterRole, live: Ready | undefined): Record<string, unknown> {
  const a: Record<string, unknown> = { name: app.name, image: app.image, port: app.port, domains: domainsOf(app), database: app.database, redis: app.redis, convex: app.convex };
  if (app.autoscale) a.autoscale = { min: app.autoscale.min, max: app.autoscale.max };
  else a.replicas = app.replicas ?? 2;
  if (stoppedLine(app, role)) a.stopped = role.stopsWorkers === "yes" ? true : "when standby";
  a.ready = live;
  return Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined));
}

function addApp(ctx: Ctx, spec: Spec, app: App, parent: string, role: ClusterRole): string {
  const live = ctx.live?.[spec.name]?.apps?.[app.name];
  return ctx.g.node(`cluster/${spec.name}/app/${app.name}`, { kind: "app", parent, lines: appLines(app, role, live), attributes: appAttributes(app, role, live) });
}

interface Data { id: string; engine: "MySQL" | "PostgreSQL" | "Redis" | "Convex" }

/** A database of the platform, with what makes it a copy of another cluster's. */
function addData(ctx: Ctx, spec: Spec, parent: string, d: { name: string; engine: Data["engine"]; detail: string; copyOf?: string }): [string, Data] {
  const id = ctx.g.node(`cluster/${spec.name}/data/${d.name}`, {
    kind: d.engine === "Redis" ? "redis" : "database", parent,
    lines: [`${d.engine} ${d.name}`, d.detail, ...(d.copyOf ? [d.copyOf] : [])],
    attributes: { name: d.name, engine: d.engine, detail: d.detail, ...(d.copyOf ? { copy: d.copyOf } : {}) },
  });
  return [d.name, { id, engine: d.engine }];
}

/** What a database of a pair is on this cluster: the main one's, a copy, or either. */
function pairNote(spec: Spec, name: string, role: ClusterRole): string | undefined {
  if (!spec.pair?.databases.includes(name)) return undefined;
  if (role.kind === "standby") return "copy, in sync";
  return role.kind === "main" ? "copied to the standby" : "in the pair";
}

function platformData(spec: Spec, role: ClusterRole): { name: string; engine: Data["engine"]; detail: string; copyOf?: string }[] {
  const p = spec.platform;
  if (!p) return [];
  const note = (name: string) => pairNote(spec, name, role);
  return [
    ...p.mysql.map((d) => ({ name: d.name, engine: "MySQL" as const, detail: `${d.size} GiB${d.backups === "hourly" ? " · hourly dumps" : ""}`, copyOf: note(d.name) })),
    ...p.postgres.map((d) => ({ name: d.name, engine: "PostgreSQL" as const, detail: `${d.instances}× · ${d.size} GiB`, copyOf: note(d.name) })),
    ...p.redis.map((d) => ({ name: d.name, engine: "Redis" as const, detail: `${d.memory} · ${d.size} GiB` })),
    ...p.convex.map((d) => ({ name: d.name, engine: "Convex" as const, detail: `${d.memory} · ${d.storage} GiB · in ${d.postgres}${d.cloudDomain ? ` · ${d.cloudDomain}` : ""}` })),
  ];
}

/** The copies a standby keeps of its main cluster's databases, as the main spec describes them. */
function standbyData(ctx: Ctx, file: string, spec: Spec): { name: string; engine: Data["engine"]; detail: string; copyOf?: string }[] {
  const standby = spec.standby;
  if (!standby) return [];
  const main = clusterAt(ctx, refOf(file, standby.of));
  const how = standby.cold ? "restored on activation" : "copy, in sync";
  return standby.databases.map((name) => {
    const pg = main?.platform?.postgres.find((d) => d.name === name);
    const my = main?.platform?.mysql.find((d) => d.name === name);
    const size = pg?.size ?? my?.size;
    return { name, engine: my ? "MySQL" as const : "PostgreSQL" as const, detail: size ? `${size} GiB` : "of the main cluster", copyOf: how };
  });
}

/** The disks of the databases: one each, one per instance of PostgreSQL. */
function addVolumes(ctx: Ctx, spec: Spec, parent: string): void {
  const p = spec.platform;
  if (!p?.storage) return;
  const disks = [...p.mysql, ...p.redis].map((d) => ({ n: 1, gib: d.size })).concat(p.postgres.map((d) => ({ n: d.instances, gib: d.size * d.instances }))).concat(p.convex.map((d) => ({ n: 1, gib: d.storage })));
  const count = disks.reduce((s, d) => s + d.n, 0) + (spec.standby?.databases.length ?? 0);
  const gib = disks.reduce((s, d) => s + d.gib, 0);
  ctx.g.node(`cluster/${spec.name}/volumes`, {
    kind: "volumes", parent, lines: ["Volumes", `${count} disk${count === 1 ? "" : "s"}${gib ? ` · ${gib} GiB` : ""}`],
    attributes: { provider: spec.provider, disks: count, gib },
  });
}

function linkApp(ctx: Ctx, spec: Spec, app: App, id: string, data: Map<string, Data>): void {
  const { g } = ctx;
  for (const [field, label] of [["database", "database"], ["redis", "redis"], ["convex", "convex"]] as const) {
    const name = app[field];
    if (!name) continue;
    const target = data.get(name);
    if (target) g.edge({ from: id, to: target.id, kind: "uses", label });
    else g.warnings.push(`App '${app.name}' of '${spec.name}' names ${field} '${name}', which its platform does not have.`);
  }
  const names = new Set((spec.apps ?? []).map((a) => a.name));
  for (const call of appCalls(app, names)) g.edge({ from: id, to: g.id(`cluster/${spec.name}/app/${call.app}`), kind: "calls", label: call.via });
  for (const o of outsideHosts(app)) {
    const ext = g.node(`external/${o.host}`, { kind: "external", parent: cloudOf(g, "outside"), lines: [o.what ?? "External", o.host], attributes: { host: o.host, ...(o.what ? { what: o.what } : {}), inferredFrom: "env" } });
    g.edge({ from: id, to: ext, kind: "uses", label: o.via });
  }
}

function addApps(ctx: Ctx, spec: Spec, parent: string, role: ClusterRole, lbs: string[], data: Map<string, Data>): void {
  const ids = (spec.apps ?? []).map((app) => [app, addApp(ctx, spec, app, parent, role)] as const);
  for (const [app, id] of ids) {
    linkApp(ctx, spec, app, id, data);
    const domains = domainsOf(app);
    if (domains.length) for (const lb of lbs) ctx.g.edge({ from: lb, to: id, kind: "serves", label: shortList(domains) });
  }
}

function clusterTitle(spec: Spec, role: ClusterRole): string {
  return `${spec.name} · ${spec.region}${role.text ? ` · ${role.text}` : ""}`;
}

/** Adds a cluster and everything in it. */
export function addCluster(ctx: Ctx, file: string, spec: Spec): void {
  const role = roleOf(ctx, file, spec);
  const live = ctx.live?.[spec.name];
  const id = ctx.g.node(`cluster/${spec.name}`, {
    kind: "cluster", parent: cloudOf(ctx.g, spec.provider), lines: [clusterTitle(spec, role)],
    attributes: { name: spec.name, provider: spec.provider, region: spec.region, file, ...(role.kind ? { role: role.kind } : {}), ...(live ? { live: { deployed: live.deployed, answers: live.answers, ...(live.reason ? { reason: live.reason } : {}), ...(live.roleNote ? { roleNote: live.roleNote } : {}) } } : {}) },
  });
  if (live?.reason) ctx.g.warnings.push(`'${spec.name}' does not answer: ${live.reason}`);
  if (live?.roleNote) ctx.g.warnings.push(`The role of '${spec.name}' in its pair could not be read: ${live.roleNote}`);
  addMachines(ctx, spec, id, role);
  const lbs = addLbs(ctx, spec, id);
  const all = [...platformData(spec, role), ...standbyData(ctx, file, spec)];
  const data = new Map(all.map((d) => addData(ctx, spec, id, d)));
  addVolumes(ctx, spec, id);
  addApps(ctx, spec, id, role, lbs, data);
}
