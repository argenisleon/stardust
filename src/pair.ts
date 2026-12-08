import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Kubectl } from "./ingress.js";
import { supersedes, TOOK_OVER, TOOK_OVER_AT, type Mark } from "./rejoin.js";
import { parseSpec, SpecError, type Spec } from "./spec.js";

/**
 * Two clusters that hold the same databases, in two clouds (`pair` in both
 * specs). One is the main cluster and the other stands by for it, and neither
 * spec says which: it is read from the clusters, from what their databases are
 * (a copy that follows, or one that accepts writes) and from the mark
 * `failover` leaves on the ones it promotes. So a failover changes no file,
 * and the old main cluster becomes the standby by applying its spec as it is.
 *
 * Once the role is known, the spec is read as the `standby` section would say
 * it (standby.ts): everything after that is the same code.
 */

export type Role = "main" | "standby";
type Engine = "postgres" | "mysql";
type DbState = "missing" | "replica" | "writable";

/** A cluster of the pair, as its databases of the pair are right now. */
export interface Side {
  name: string;
  /** Deployed from this computer: its state can be read. */
  deployed: boolean;
  answers: boolean;
  /** One per database of the pair, in the order of the spec. */
  dbs: { state: DbState; mark?: Mark }[];
}

export interface Decision {
  role: Role;
  why: string;
  /** As standby: its databases from before a failover are deleted and copied again. */
  replaces?: boolean;
  /** As main: a failover promoted its databases and the other cluster does not follow yet, so failover may run again to finish. */
  tookOver?: boolean;
  /** Said with the role: what could not be checked. */
  warning?: string;
}

const NS = "databases";
const inDb = ["-n", NS];
const CLUSTERS = "clusters.postgresql.cnpg.io";

/** Which cluster is the main one, from what both hold. Throws when it cannot be told. */
export function decide(own: Side, peer: Side): Decision {
  if (own.deployed && !own.answers) throw new SpecError(`Cluster '${own.name}' does not answer, so whether it is the main cluster of its pair with '${peer.name}' cannot be read. Nothing was changed.`);
  if (has(own, "replica")) {
    return { role: "standby", why: has(own, "writable") ? "a failover promoted only some of its databases: run failover again to finish" : `its databases follow the ones of '${peer.name}'` };
  }
  return has(own, "writable") ? whenWritable(own, peer) : whenEmpty(own, peer);
}

const has = (side: Side, state: DbState) => side.dbs.some((d) => d.state === state);

/** The marks of the databases that accept writes in both clusters. */
const inBoth = (own: Side, peer: Side) =>
  own.dbs.flatMap((d, i) => (d.state === "writable" && peer.dbs[i]?.state === "writable" ? [{ mine: d.mark, theirs: peer.dbs[i]!.mark }] : []));

/** This cluster's databases accept writes: the main one, unless the other took over from it since. */
function whenWritable(own: Side, peer: Side): Decision {
  const both = inBoth(own, peer);
  if (both.some((b) => supersedes(b.theirs, b.mine, own.name))) return { role: "standby", replaces: true, why: `'${peer.name}' took over from it in a failover` };
  if (!peer.deployed) return { role: "main", why: `its databases accept writes, and '${peer.name}' is not deployed from here` };
  const tookOver = own.dbs.some((d) => d.state === "writable" && d.mark?.from === peer.name) && !has(peer, "replica");
  if (!peer.answers) {
    return { role: "main", tookOver, why: "its databases accept writes", warning: `'${peer.name}' does not answer, so it could not be asked whether it took over since. If it did, do not go on: both would write.` };
  }
  if (!both.length) return { role: "main", tookOver, why: "its databases accept writes" };
  if (both.some((b) => supersedes(b.mine, b.theirs, peer.name))) return { role: "main", tookOver, why: `it took over from '${peer.name}' in a failover` };
  throw new SpecError([
    `Clusters '${own.name}' and '${peer.name}' both hold databases of their pair that accept writes, and neither took over from the other in a failover, so which is the main one cannot be told.`,
    `Decide which holds the data to keep and delete the databases of the pair, and their disks, in the other: its apply copies them again. Nothing was changed.`,
  ].join("\n"));
}

/** None of the databases of the pair is here yet: whoever holds them is the main one. */
function whenEmpty(own: Side, peer: Side): Decision {
  if (!peer.deployed) return { role: "main", why: `'${peer.name}' is not deployed from here: this is the first cluster of the pair` };
  if (!peer.answers) throw new SpecError(`Cluster '${peer.name}' does not answer, and '${own.name}' has none of the databases of their pair yet: creating them empty here could leave two main clusters. Apply '${own.name}' when '${peer.name}' answers. Nothing was changed.`);
  if (has(peer, "writable")) return { role: "standby", why: `'${peer.name}' holds the databases` };
  if (has(peer, "replica")) {
    throw new SpecError(`The databases of '${peer.name}' follow the ones of '${own.name}', which has none. If '${own.name}' lost them, run failover with the spec of '${peer.name}' first: it becomes the main cluster, and '${own.name}' then copies them from it. Nothing was changed.`);
  }
  return { role: "main", why: "neither cluster has the databases yet: the first to be applied creates them" };
}

/** The spec of a pair read as its role says: a standby follows the databases of the pair instead of creating them. */
export function asRole(spec: Spec, role: Role): Spec {
  const pair = spec.pair;
  if (!pair || role === "main") return spec;
  const shared = new Set(pair.databases);
  const platform = spec.platform && { ...spec.platform, postgres: spec.platform.postgres.filter((d) => !shared.has(d.name)), mysql: spec.platform.mysql.filter((d) => !shared.has(d.name)) };
  return {
    ...spec,
    ...(platform ? { platform } : {}),
    standby: { of: pair.with, databases: pair.databases, ...(pair.traffic ? { traffic: pair.traffic } : {}) },
  };
}

const engineOf = (spec: Spec, name: string): Engine | undefined =>
  spec.platform?.postgres.some((d) => d.name === name) ? "postgres" : spec.platform?.mysql.some((d) => d.name === name) ? "mysql" : undefined;

/** Reads the spec of the other cluster and checks both describe the same pair. */
export async function readPeer(spec: Spec, baseDir: string): Promise<Spec> {
  const pair = spec.pair!;
  const peer = parseSpec(await readFile(path.resolve(baseDir, pair.with), "utf8"));
  if (peer.name === spec.name) throw new SpecError("pair.with is the spec of the other cluster of the pair, not of this one.");
  if (!peer.pair) throw new SpecError(`The spec of '${peer.name}' (${pair.with}) has no pair section: both clusters carry it. Add to it pair: { with: <the spec of '${spec.name}'>, databases: [${pair.databases.join(", ")}] }.`);
  for (const name of pair.databases) {
    const mine = engineOf(spec, name);
    const theirs = peer.pair.databases.includes(name) ? engineOf(peer, name) : undefined;
    if (!theirs) throw new SpecError(`'${name}' is in the pair of '${spec.name}' and not in the pair of '${peer.name}': both specs list the same databases, in platform and in pair.databases.`);
    if (mine !== theirs) throw new SpecError(`'${name}' is ${mine === "postgres" ? "PostgreSQL" : "MySQL"} in '${spec.name}' and ${theirs === "postgres" ? "PostgreSQL" : "MySQL"} in '${peer.name}': the same engine in both.`);
  }
  return peer;
}

type Notes = { spec?: { replica?: { enabled?: boolean } }; metadata?: { annotations?: Record<string, string> } };

/** A MySQL copy, by its marks: one being made, not yet following, counts as a copy, and apply goes on with it. */
const mysqlFollows = (notes: Record<string, string>): boolean =>
  notes["stardust.dev/promoted"] !== "true" && (notes["stardust.dev/cloned"] === "true" || !!notes["stardust.dev/replica-of"]);

/** One database of the pair in a cluster: missing, a copy that follows, or one that accepts writes. */
async function stateOf(run: Kubectl, name: string, engine: Engine, postgresInstalled: boolean): Promise<Side["dbs"][number]> {
  if (engine === "postgres" && !postgresInstalled) return { state: "missing" };
  const raw = await run(["get", engine === "postgres" ? CLUSTERS : "statefulset", name, ...inDb, "--ignore-not-found", "-o", "json"]);
  return raw.trim() ? readState(JSON.parse(raw) as Notes, engine) : { state: "missing" };
}

function readState(found: Notes, engine: Engine): Side["dbs"][number] {
  const notes = found.metadata?.annotations ?? {};
  const follows = engine === "postgres" ? found.spec?.replica?.enabled === true : mysqlFollows(notes);
  const from = notes[TOOK_OVER];
  return { state: follows ? "replica" : "writable", ...(from ? { mark: { from, at: notes[TOOK_OVER_AT] ?? "" } } : {}) };
}

/** What reading a cluster needs; replaced in tests. */
export interface PairIO {
  /** kubectl of a cluster deployed from here, or undefined when it was not. */
  cluster: (spec: Spec) => Promise<Kubectl | undefined>;
  /** Its spec as last applied here, and the public addresses of its nodes when its state can be read. */
  deployed: (spec: Spec) => Promise<{ applied?: Spec; addresses?: string[] }>;
}

const realIO: PairIO = {
  cluster: async (spec) => {
    const engine = await import("./engine.js");
    const dir = engine.workdir(spec);
    return (await engine.loadApplied(dir)) ? (args, stdin) => engine.kubectl(dir, args, stdin) : undefined;
  },
  deployed: async (spec) => {
    const engine = await import("./engine.js");
    const dir = engine.workdir(spec);
    const applied = await engine.loadApplied(dir);
    if (!applied) return {};
    return { applied, addresses: await engine.nodeAddresses(dir).catch(() => undefined) };
  },
};

/** Where a database answers the copy of another cluster, on every node. */
const SYNC_PORTS: Record<Engine, number> = { postgres: 30432, mysql: 30306 };

/**
 * The spec with the port of each engine of the pair open to the nodes of the
 * other cluster, as `inbound` rules: whichever is the main one, the other
 * follows it through that port. Addresses the spec already lists stay. When
 * the other cluster's cannot be read from here (not deployed yet, or deployed
 * elsewhere), the ones of the last apply are kept, so a plan made elsewhere
 * does not close the port.
 */
export function withPeerInbound(spec: Spec, peer: string, peerAddresses: string[] | undefined, applied: Spec | undefined): Spec {
  if (!spec.pair) return spec;
  const ports = [...new Set(spec.pair.databases.flatMap((name) => { const e = engineOf(spec, name); return e ? [SYNC_PORTS[e]] : []; }))];
  const fromOf = (s: Spec | undefined, port: number) => s?.inbound?.find((r) => r.port === port)?.from ?? [];
  const inbound = [...(spec.inbound ?? [])];
  for (const port of ports) {
    const theirs = peerAddresses ? peerAddresses.map((ip) => `${ip}/32`) : fromOf(applied, port);
    const from = [...new Set([...fromOf(spec, port), ...theirs])];
    if (!from.length) continue;
    const at = inbound.findIndex((r) => r.port === port);
    if (at >= 0) inbound[at] = { ...inbound[at]!, from };
    else inbound.push({ port, from, note: `Databases of the pair with ${peer}` });
  }
  return inbound.length ? { ...spec, inbound } : spec;
}

/** For plan and rollout: the spec of a cluster of a pair with its database ports open to the other (withPeerInbound). */
export async function openToPeer(spec: Spec, baseDir: string | undefined, io: PairIO = realIO): Promise<Spec> {
  if (!spec.pair) return spec;
  if (!baseDir) throw new SpecError("A cluster of a pair needs the folder of its spec, to read the other's: give the spec file (specFile), not its text.");
  const peer = await readPeer(spec, baseDir);
  const [own, other] = await Promise.all([io.deployed(spec), io.deployed(peer)]);
  return withPeerInbound(spec, peer.name, other.addresses, own.applied);
}

async function sideOf(spec: Spec, dbs: { name: string; engine: Engine }[], io: PairIO): Promise<Side> {
  const none = dbs.map(() => ({ state: "missing" as const }));
  const run = await io.cluster(spec);
  if (!run) return { name: spec.name, deployed: false, answers: false, dbs: none };
  const answers = await run(["get", "--raw", "/readyz", "--request-timeout=10s"]).then(() => true, () => false);
  if (!answers) return { name: spec.name, deployed: true, answers: false, dbs: none };
  const postgresInstalled = (await run(["get", "crd", CLUSTERS, "--ignore-not-found", "-o", "name"])).trim() !== "";
  return { name: spec.name, deployed: true, answers: true, dbs: await Promise.all(dbs.map((d) => stateOf(run, d.name, d.engine, postgresInstalled))) };
}

export interface Resolved {
  /** The spec as its role says (asRole); the same spec when it has no pair. */
  spec: Spec;
  /** Only for a spec with a pair. */
  decision?: Decision;
  peer?: Spec;
}

/** The role of a cluster in its pair, read from both clusters, and its spec read that way. */
export async function resolvePair(spec: Spec, baseDir: string | undefined, io: PairIO = realIO): Promise<Resolved> {
  if (!spec.pair) return { spec };
  if (!baseDir) throw new SpecError("A cluster of a pair needs the folder of its spec, to read the other's: give the spec file (specFile), not its text.");
  const peer = await readPeer(spec, baseDir);
  const dbs = spec.pair.databases.map((name) => ({ name, engine: engineOf(spec, name)! }));
  const decision = decide(await sideOf(spec, dbs, io), await sideOf(peer, dbs, io));
  return { spec: asRole(spec, decision.role), decision, peer };
}

/**
 * For plan: the role as both clusters are now, and the spec read that way.
 * When it cannot be read (a cluster that does not answer), plan still shows
 * the machines, which may be what brings it back: apply reads the role again.
 */
export async function planRole(spec: Spec, baseDir: string | undefined, io: PairIO = realIO): Promise<{ spec: Spec; lines: string[] }> {
  try {
    const resolved = await resolvePair(spec, baseDir, io);
    return { spec: resolved.spec, lines: describeRole(resolved) };
  } catch (err) {
    if (!(err instanceof SpecError)) throw err;
    return { spec, lines: [`Warning: the role of '${spec.name}' in its pair could not be read: ${err.message.replace(/ ?Nothing was changed\.$/, "")}`, "apply reads it again after the machines, and leaves the platform and the apps as they are if it still cannot."] };
  }
}

/** The role in words, for plan and apply. Empty for a spec without a pair. */
export function describeRole(r: Resolved): string[] {
  const { decision, peer } = r;
  const pair = r.spec.pair;
  if (!decision || !peer || !pair) return [];
  const dbs = pair.databases.join(", ");
  if (decision.role === "main") {
    return [
      `Pair with '${peer.name}': '${r.spec.name}' is the main cluster (${decision.why}). Its ${dbs} accept writes and its apps all run.`,
      ...(decision.warning ? [`Warning: ${decision.warning}`] : []),
    ];
  }
  return [
    `Pair with '${peer.name}': '${r.spec.name}' stands by (${decision.why}). apply follows, in sync, ${dbs} of '${peer.name}'${pair.traffic ? `, and puts ${pair.traffic === "cloudflare" ? "Cloudflare" : "the DNS of the witnesses"} in front of both clusters` : ""}; its apps without a port stay stopped until a failover.`,
    ...(decision.replaces ? [`apply first deletes ${dbs} of '${r.spec.name}' from before the failover, disks included, and copies them again from '${peer.name}': anything '${r.spec.name}' wrote after the failover is lost. apply refuses to, unless it is given --replace-databases (replaceDatabases: true in the MCP tool).`] : []),
  ];
}
