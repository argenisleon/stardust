import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BackupConfig } from "./backup.js";
import type { Kubectl } from "./ingress.js";
import { domainsOf, parseSpec, SpecError, type Spec } from "./spec.js";

/**
 * A cluster that stands by for another one, in another cloud (`standby` in its
 * spec). `apply` keeps a copy in sync of the databases named, as
 * postgres-replica --sync and mysql-replica do, and renews what they need.
 * While it stands by, its apps without a port (queues, schedulers) stay
 * stopped: its databases only read. `failover` makes it the main cluster.
 *
 * A cluster of a pair (pair.ts) that stands by is read as one with this
 * section, and keeps its `pair`: that is how the messages here tell them apart.
 */

const NS = "databases";
const CLUSTERS = "clusters.postgresql.cnpg.io";
const inDb = ["-n", NS];
/** Renewed by apply this long before the certificate copied from the main cluster expires. */
export const RENEW_DAYS = 30;

/** The main cluster, seen from the one that stands by for it. */
export interface Main {
  spec: Spec;
  /** As last applied: the firewall that is really there. */
  applied: Spec;
  run: Kubectl;
  /** Public addresses of its nodes. */
  addresses: string[];
}

export interface StandbyOptions {
  log?: (message: string) => void;
  now?: () => Date;
  /** Delete the databases this cluster had before a failover it lost, to copy them again. Without it, apply refuses. */
  replaceDatabases?: boolean;
}

export type Engine = "postgres" | "mysql";

/** Reads the spec of the main cluster, from the folder of the standby's. */
export async function readMain(spec: Spec, baseDir: string): Promise<Spec> {
  if (!spec.standby) throw new SpecError(`Cluster '${spec.name}' stands by for none: its spec has no standby section.`);
  const main = parseSpec(await readFile(path.resolve(baseDir, spec.standby.of), "utf8"));
  if (main.name === spec.name) throw new SpecError("standby.of is the spec of another cluster, the main one.");
  if (main.standby) throw new SpecError(`Cluster '${main.name}' stands by for another itself: follow the main one.`);
  return main;
}

/** Each database of the standby section, with its engine and size in the main cluster. */
export function databasesOf(spec: Spec, main: Spec): { name: string; engine: Engine; size: number; instances: number }[] {
  return spec.standby!.databases.map((name) => {
    const pg = main.platform?.postgres.find((d) => d.name === name);
    if (pg) return { name, engine: "postgres" as const, size: pg.size, instances: pg.instances };
    const my = main.platform?.mysql.find((d) => d.name === name);
    if (my) return { name, engine: "mysql" as const, size: my.size, instances: 1 };
    if (main.platform?.redis.some((r) => r.name === name)) throw new SpecError(`'${name}' is a Redis of cluster '${main.name}': it is not copied. List a Redis in the platform of this cluster instead; it starts empty.`);
    throw new SpecError(`The platform of cluster '${main.name}' has no database '${name}'.`);
  });
}

const annotationsOf = async (run: Kubectl, kind: string, name: string): Promise<Record<string, string> | undefined> => {
  const raw = await run(["get", kind, name, ...inDb, "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) return undefined;
  return (JSON.parse(raw) as { metadata?: { annotations?: Record<string, string> } }).metadata?.annotations ?? {};
};

/** The main cluster, from the state of its last apply here. */
async function loadMain(spec: Spec, baseDir: string): Promise<Main & { dir: string }> {
  const engine = await import("./engine.js");
  const mainSpec = await readMain(spec, baseDir);
  const dir = engine.workdir(mainSpec);
  const applied = await engine.loadApplied(dir);
  if (!applied) throw new SpecError(`Cluster '${mainSpec.name}' is not deployed from here. Run this where its plan and apply were run.`);
  return { spec: mainSpec, applied, dir, run: (args, stdin) => engine.kubectl(dir, args, stdin), addresses: await engine.nodeAddresses(dir) };
}

/** `apply` of a standby cluster: its copies of the main cluster's databases. */
export async function standbyStep(spec: Spec, dir: string, run: Kubectl, opts: { baseDir?: string; log?: (m: string) => void; replaceDatabases?: boolean }): Promise<string[]> {
  const engine = await import("./engine.js");
  const { backupConfig } = await import("./backup.js");
  if (!opts.baseDir) throw new SpecError("A standby cluster needs the folder of its spec, to read the main one's: give plan the spec file (specFile), not its text.");
  const config = backupConfig();
  if (!config) throw new SpecError("The copies of the databases need the STARDUST_BACKUP_ variables; see docs/postgresql.md.");
  const main = await loadMain(spec, opts.baseDir);
  return applyStandby(spec, config, run, main, await engine.nodeAddresses(dir), { log: opts.log, replaceDatabases: opts.replaceDatabases });
}

/**
 * For apply, before it changes any machine: the databases of this standby that
 * its step would delete, because the main cluster took over from this one in a
 * failover. Reads only; empty when there are none.
 */
export async function retiredDatabases(spec: Spec, run: Kubectl, baseDir: string): Promise<{ main: string; names: string[] }> {
  const rejoin = await import("./rejoin.js");
  const main = await loadMain(spec, baseDir);
  const old = await rejoin.retired(spec.name, run, { name: main.spec.name, run: main.run }, databasesOf(spec, main.spec));
  return { main: main.spec.name, names: old.map((d) => `'${d.name}'`) };
}

/**
 * The certificates of the apps' domains, from the main cluster to this one:
 * with DNS in front, visitors reach this cluster straight, so it must already
 * hold a valid certificate when it takes over, and its health check must pass
 * over HTTPS. cert-manager here sees them current and does not ask again
 * until their renewal time; apply copies them again each time.
 */
export async function copyCertificates(spec: Spec, from: Kubectl, to: Kubectl): Promise<string[]> {
  const { FOLLOW } = await import("./deployer.js");
  const lines: string[] = [];
  for (const app of (spec.apps ?? []).filter((a) => domainsOf(a).length > 0)) {
    // One certificate per app, with every domain of it.
    const name = `${app.name}-tls`;
    const hosts = domainsOf(app).join(", ");
    const raw = await from(["get", "secret", name, "-n", FOLLOW.namespace, "--ignore-not-found", "-o", "json"]);
    if (!raw.trim()) {
      lines.push(`${hosts}: the main cluster has no certificate yet; apply again once it has one.`);
      continue;
    }
    const secret = JSON.parse(raw) as { type: string; data: Record<string, string>; metadata: { labels?: Record<string, string>; annotations?: Record<string, string> } };
    const annotations = Object.fromEntries(Object.entries(secret.metadata.annotations ?? {}).filter(([k]) => k.startsWith("cert-manager.io/")));
    await to(["apply", "-f", "-"], JSON.stringify({
      apiVersion: "v1", kind: "Secret", type: secret.type, data: secret.data,
      metadata: { name, namespace: FOLLOW.namespace, labels: secret.metadata.labels ?? {}, annotations },
    }));
    lines.push(`${hosts}: certificate copied from the main cluster.`);
  }
  return lines;
}

/** `apply` of a standby cluster with traffic: a balancer in front of both. */
export async function trafficStep(spec: Spec, dir: string, opts: { baseDir?: string; request?: typeof fetch }): Promise<string[]> {
  if (!spec.standby?.traffic) return [];
  const engine = await import("./engine.js");
  const { routesOf, trafficFor } = await import("./traffic/index.js");
  const main = await loadMain(spec, opts.baseDir ?? ".");
  const routes = routesOf(main.applied, await engine.poolAddresses(main.dir), spec, await engine.poolAddresses(dir));
  const certificates = spec.standby.traffic === "cloudflare" ? [] : await copyCertificates(spec, main.run, (args, stdin) => engine.kubectl(dir, args, stdin));
  const traffic = await trafficFor(spec.standby.traffic, { ...(opts.baseDir ? { baseDir: opts.baseDir } : {}), ...(opts.request ? { request: opts.request } : {}) });
  return [...certificates, ...(await traffic.ensure(routes))];
}

/**
 * `apply` of the main cluster of a pair with Cloudflare in front: its pool in
 * the balancer follows its load balancer's address, in case it was made again.
 * The standby's apply sets both; this is for when only the main one is applied.
 */
export async function followTrafficStep(spec: Spec, dir: string, opts: { baseDir?: string; request?: typeof fetch }): Promise<string[]> {
  if (spec.standby || spec.pair?.traffic !== "cloudflare") return [];
  if (!opts.baseDir) throw new SpecError("A pair needs the folder of its spec, to read the other one's: give plan the spec file (specFile), not its text.");
  const engine = await import("./engine.js");
  const { readPeer } = await import("./pair.js");
  const { siteOf } = await import("./traffic/routes.js");
  const { cloudflareAccount } = await import("./cloudflare.js");
  const { followAddress } = await import("./traffic/cloudflare.js");
  const peer = await readPeer(spec, opts.baseDir);
  return followAddress(cloudflareAccount(), [spec.name, peer.name], siteOf(spec, await engine.poolAddresses(dir)), opts.request);
}

/** What `apply` does for the standby section. One line per database. */
export async function applyStandby(spec: Spec, config: BackupConfig, run: Kubectl, main: Main, ownAddresses: string[], opts: StandbyOptions = {}): Promise<string[]> {
  const dbs = databasesOf(spec, main.spec);
  const c: Copy = {
    spec, config, run, main, ownAddresses,
    log: opts.log ?? (() => {}),
    now: (opts.now ?? (() => new Date()))(),
    replace: !!opts.replaceDatabases,
    peer: { spec: main.spec, applied: main.applied, run: main.run, addresses: main.addresses },
  };
  const pg = dbs.filter((d) => d.engine === "postgres");
  const my = dbs.filter((d) => d.engine === "mysql");
  return [...(pg.length ? await postgresCopies(c, pg) : []), ...(my.length ? await mysqlCopies(c, my) : [])];
}

/** What every database copy of a standby needs. */
interface Copy {
  spec: Spec;
  config: BackupConfig;
  run: Kubectl;
  main: Main;
  ownAddresses: string[];
  log: (message: string) => void;
  now: Date;
  /** Whether the databases from before a failover may be deleted (apply's --replace-databases). */
  replace: boolean;
  peer: { spec: Spec; applied: Main["applied"]; run: Kubectl; addresses: Main["addresses"] };
}

type Database = ReturnType<typeof databasesOf>[number];

/**
 * The old main cluster coming back: what it had before the failover goes.
 * After the engine is installed, since a new standby does not have it yet.
 */
async function replaceRetired(c: Copy, dbs: Database[]): Promise<string[]> {
  const rejoin = await import("./rejoin.js");
  return rejoin.replaceRetired(c.spec.name, c.run, { name: c.main.spec.name, run: c.main.run }, dbs, c.log, c.replace);
}

async function postgresCopies(c: Copy, dbs: Database[]): Promise<string[]> {
  const pg = await import("./postgres.js");
  await pg.ensurePostgres(c.spec, c.config, c.run, c.log);
  const lines = await replaceRetired(c, dbs);
  for (const db of dbs) lines.push(await postgresCopy(c, db, pg));
  return lines;
}

/** One PostgreSQL copy: created, its certificate renewed when close to expiring, or left alone. */
async function postgresCopy(c: Copy, db: Database, pg: typeof import("./postgres.js")): Promise<string> {
  const from = c.main.spec.name;
  const exists = (await c.run(["get", CLUSTERS, db.name, ...inDb, "--ignore-not-found", "-o", "name"])).trim() !== "";
  if (exists) {
    const replica = await c.run(["get", CLUSTERS, db.name, ...inDb, "--ignore-not-found", "-o", "jsonpath={.spec.replica.enabled}"]);
    if (replica.trim() !== "true") throw promoted(c.spec, db.name);
    const expires = Number((await annotationsOf(c.run, "secret", `${db.name}-source-replication`))?.[pg.CERT_EXPIRES] ?? 0);
    if (expires * 1000 > c.now.getTime() + RENEW_DAYS * 86_400_000) return `PostgreSQL '${db.name}': follows '${from}' in sync.`;
  }
  c.log(exists ? `Renewing the certificate of '${db.name}' copied from '${from}'` : `Creating '${db.name}', a copy in sync of the one of '${from}'`);
  await pg.syncReplica(c.spec, c.config, { name: db.name, from: db.name, size: db.size, instances: db.instances }, c.run, c.peer, c.ownAddresses, { log: c.log });
  return `PostgreSQL '${db.name}': ${exists ? "certificate renewed" : "created"}, follows '${from}' in sync.`;
}

async function mysqlCopies(c: Copy, dbs: Database[]): Promise<string[]> {
  const my = await import("./mysql.js");
  const sync = await import("./mysql-sync.js");
  await my.installMysql(c.spec, c.config, c.run);
  const lines = await replaceRetired(c, dbs);
  for (const db of dbs) {
    const notes = await annotationsOf(c.run, "statefulset", db.name);
    if (notes?.[sync.PROMOTED] === "true") throw promoted(c.spec, db.name);
    if (notes?.[sync.CLONED] === "true") {
      lines.push(`MySQL '${db.name}': follows '${c.main.spec.name}' semi-synchronously.`);
      continue;
    }
    c.log(`Creating MySQL '${db.name}', a copy in sync of the one of '${c.main.spec.name}'`);
    await sync.mysqlSyncReplica(c.spec, { name: db.name, from: db.name, size: db.size }, c.run, c.peer, c.ownAddresses, { log: c.log });
    lines.push(`MySQL '${db.name}': created, follows '${c.main.spec.name}' semi-synchronously.`);
  }
  return lines;
}

const promoted = (spec: Spec, name: string) => new SpecError(spec.pair ? [
  `'${name}' of cluster '${spec.name}' accepts writes, and other databases of its pair still follow: a failover stopped half way.`,
  "Run failover again with this spec: it goes on with the ones left. Nothing was changed.",
].join("\n") : [
  `'${name}' of cluster '${spec.name}' accepts writes, so it cannot follow another. Either:`,
  `  - a failover made this cluster the main one: take standby out of its spec and put its databases in its platform (failover printed how); or`,
  `  - this was the main cluster, and the one in standby.of took over in a failover that did not mark it (from before this was done).`,
  `    Then delete '${name}' here, and its disks, and apply again: it is copied from the main cluster.`,
  "Nothing was changed.",
].join("\n"));

/** Promotes the copies still following, at once (the apps are down until the last one is), and marks them all as taken over. */
async function promote(run: Kubectl, pending: Database[], dbs: Database[], from: string, log: (message: string) => void): Promise<string> {
  const pg = await import("./postgres.js");
  const sync = await import("./mysql-sync.js");
  log(`Promoting ${pending.map((d) => d.name).join(", ") || "nothing: every database already was"}`);
  const results = await Promise.allSettled(pending.map((db) => (db.engine === "postgres" ? pg.promoteDatabase(db.name, run, { log }) : sync.mysqlPromote(db.name, run))));
  const failed = results.flatMap((r, i) => (r.status === "rejected" ? [`${pending[i]!.name}: ${(r.reason as Error).message.split("\n")[0]}`] : []));
  if (failed.length) {
    throw new SpecError(`Not every database was promoted, so the apps and the visitors were left as they were:\n${failed.join("\n")}\nFix that and run failover again: it goes on with the ones left.`);
  }
  // So that the old main cluster, standing by for this one, knows its databases are old.
  await (await import("./rejoin.js")).markTakeover(run, dbs, from);
  return `Promoted, they accept writes: ${dbs.map((d) => d.name).join(", ")}.`;
}

export interface FailoverSteps {
  /** Whether the main cluster answers. */
  reachable: () => Promise<boolean>;
  /** Starts the apps this cluster kept stopped while it stood by. */
  startApps: () => Promise<string>;
  /** Sends every visitor here, and none to the main cluster. */
  switchTraffic?: () => Promise<string[]>;
  /** Anything else after the switch, such as telling the monitor; failures are reported, not thrown. */
  after?: () => Promise<string[]>;
  log?: (message: string) => void;
}

/**
 * Makes the standby cluster the main one. When the main cluster still answers,
 * its apps are stopped first, so that nothing writes in two places.
 */
export async function failover(spec: Spec, run: Kubectl, main: { spec: Spec; run: Kubectl }, steps: FailoverSteps): Promise<string> {
  const log = steps.log ?? (() => {});
  const dbs = databasesOf(spec, main.spec);
  const lines: string[] = [];

  // Before any change. Promoted ones are from a failover that stopped half way: it goes on with the rest.
  const sync = await import("./mysql-sync.js");
  const state = async (db: (typeof dbs)[number]): Promise<"replica" | "promoted" | "missing"> => {
    if (db.engine === "postgres") {
      if (!(await run(["get", CLUSTERS, db.name, ...inDb, "--ignore-not-found", "-o", "name"])).trim()) return "missing";
      return (await run(["get", CLUSTERS, db.name, ...inDb, "-o", "jsonpath={.spec.replica.enabled}"])).trim() === "true" ? "replica" : "promoted";
    }
    const notes = await annotationsOf(run, "statefulset", db.name);
    if (notes?.[sync.CLONED] !== "true") return "missing";
    return notes[sync.PROMOTED] === "true" ? "promoted" : "replica";
  };
  const states = await Promise.all(dbs.map(state));
  const missing = dbs.filter((_, i) => states[i] === "missing").map((d) => d.name);
  if (missing.length) throw new SpecError(`Cluster '${spec.name}' has no copy of ${missing.join(", ")}: run its apply first. Nothing was changed.`);
  const pending = dbs.filter((_, i) => states[i] === "replica");

  log(`Asking whether cluster '${main.spec.name}' answers`);
  if (await steps.reachable()) {
    log(`'${main.spec.name}' answers: stopping its apps, so that only this cluster writes`);
    const { FOLLOW } = await import("./deployer.js");
    await main.run(["delete", "horizontalpodautoscalers", "--all", "-n", FOLLOW.namespace, "--ignore-not-found"]);
    // Only the apps: the deployer that follows their images would start nothing new.
    await main.run(["scale", "deployment", "-n", FOLLOW.namespace, "-l", FOLLOW.label, "--replicas=0"]);
    lines.push(`'${main.spec.name}' answered: its apps were stopped.${dbs.length ? " Its databases are still there; do not use them again." : ""}`);
  } else {
    lines.push(dbs.length
      ? `'${main.spec.name}' does not answer. If it comes back, its apps will run against its old databases: stop them, or destroy it.`
      : `'${main.spec.name}' does not answer. If it comes back, its apps will run too, against the same database as these: stop them at once, or destroy it.`);
  }

  if (dbs.length) lines.push(await promote(run, pending, dbs, main.spec.name, log));
  // Of a pair without databases, its mark says it is the main one now, and the old main one's is older (pair.ts).
  else if (spec.pair) await (await import("./pair.js")).markRole(run, "main", main.spec.name);

  log("Starting the apps");
  lines.push(await steps.startApps());
  if (steps.switchTraffic) {
    log("Sending the visitors here");
    lines.push(...(await steps.switchTraffic()));
  }
  if (steps.after) lines.push(...(await steps.after()));
  return [...lines, "", ...nextSteps(spec, main.spec.name, dbs)].join("\n");
}

/** What to do after a failover, to be protected again. */
function nextSteps(spec: Spec, oldMain: string, dbs: Database[]): string[] {
  const names = dbs.map((d) => d.name).join(", ");
  if (spec.pair) {
    return [
      `Cluster '${spec.name}' is the main one of the pair. No spec needs a change.`,
      dbs.length
        ? `To be protected again, run plan and apply of '${oldMain}' once it answers: it becomes the standby. Its ${names} from before the failover are deleted, disks included, and copied again from this cluster. Or destroy it, and pair this cluster with a new one in another cloud.`
        : `To be protected again, run plan and apply of '${oldMain}' once it answers: it becomes the standby, and its apps without a port stay stopped. Or destroy it, and pair this cluster with a new one in another cloud.`,
    ];
  }
  return standbyNextSteps(spec, oldMain, dbs);
}

/** After a failover with a standby section: the specs to edit. */
function standbyNextSteps(spec: Spec, oldMain: string, dbs: Database[]): string[] {
  const names = dbs.map((d) => d.name).join(", ");
  const traffic = spec.standby?.traffic ? `, traffic: ${JSON.stringify(spec.standby.traffic)}` : "";
  if (!dbs.length) {
    return [
      `Cluster '${spec.name}' is the main one. In its spec, take out the standby section.`,
      `To be protected again, make '${oldMain}' stand by for this one, once it answers: add to its spec standby: { of: <this spec>${traffic} } and apply it. Or destroy it, and create a standby in another cloud.`,
    ];
  }
  const pgs = dbs.filter((d) => d.engine === "postgres").map((d) => `{ name: ${d.name}, size: ${d.size}, instances: ${d.instances} }`);
  const mys = dbs.filter((d) => d.engine === "mysql").map((d) => `{ name: ${d.name}, size: ${d.size} }`);
  return [
    `Cluster '${spec.name}' is the main one. In its spec, take out the standby section and add to platform:`,
    ...(pgs.length ? [`  postgres: [${pgs.join(", ")}]`] : []),
    ...(mys.length ? [`  mysql: [${mys.join(", ")}]`] : []),
    `To be protected again, make '${oldMain}' stand by for this one, once it answers: in its spec, take ${names} out of its platform and add`,
    `  standby: { of: <this spec>, databases: [${names}]${traffic} }`,
    `and apply it: its databases from before the failover are deleted and copied again from this cluster. Or destroy it, and create a standby in another cloud.`,
  ];
}
