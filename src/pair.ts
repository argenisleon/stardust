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
 *
 * A pair may hold no databases, when its apps use one outside both clusters
 * (such as AWS RDS). Then each cluster keeps its role on a mark (ROLE_MARK),
 * read as a database would be: "main" as one that accepts writes, "standby"
 * as a copy that follows. apply writes it, and failover moves it.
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
  /** One per database of the pair, in the order of the spec; of a pair without databases, its role mark. */
  dbs: { state: DbState; mark?: Mark }[];
  /** A pair without databases: dbs is its role mark. */
  appsOnly?: boolean;
}

/** How the role is said: from the databases, or from the mark of a pair without them. */
const SAY = {
  dbs: { holds: (p: string) => `'${p}' holds the databases`, follows: (p: string) => `its databases follow the ones of '${p}'`, writes: "its databases accept writes" },
  apps: { holds: (p: string) => `'${p}' is the main cluster`, follows: (p: string) => `it stands by for '${p}'`, writes: "it is marked as the main cluster" },
};
const say = (side: Side) => (side.appsOnly ? SAY.apps : SAY.dbs);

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
    return { role: "standby", why: has(own, "writable") ? "a failover promoted only some of its databases: run failover again to finish" : say(own).follows(peer.name) };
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
  const writes = say(own).writes;
  if (!peer.deployed) return { role: "main", why: `${writes}, and '${peer.name}' is not deployed from here` };
  const tookOver = own.dbs.some((d) => d.state === "writable" && d.mark?.from === peer.name) && !has(peer, "replica");
  if (!peer.answers) {
    return { role: "main", tookOver, why: writes, warning: `'${peer.name}' does not answer, so it could not be asked whether it took over since. If it did, do not go on: both would write.` };
  }
  if (!both.length) return { role: "main", tookOver, why: writes };
  if (both.some((b) => supersedes(b.mine, b.theirs, peer.name))) return { role: "main", tookOver, why: `it took over from '${peer.name}' in a failover` };
  throw new SpecError(own.appsOnly ? [
    `Clusters '${own.name}' and '${peer.name}' are both marked as the main one of their pair, and neither took over from the other in a failover, so which is the main one cannot be told.`,
    `Decide which stands by and, in it, delete its mark (kubectl delete configmap ${ROLE_MARK.name} -n ${ROLE_MARK.namespace}): its apply then makes it the standby. Nothing was changed.`,
  ].join("\n") : [
    `Clusters '${own.name}' and '${peer.name}' both hold databases of their pair that accept writes, and neither took over from the other in a failover, so which is the main one cannot be told.`,
    `Decide which holds the data to keep and delete the databases of the pair, and their disks, in the other: its apply copies them again. Nothing was changed.`,
  ].join("\n"));
}

/** None of the databases of the pair is here yet: whoever holds them is the main one. */
function whenEmpty(own: Side, peer: Side): Decision {
  if (!peer.deployed) return { role: "main", why: `'${peer.name}' is not deployed from here: this is the first cluster of the pair` };
  if (!peer.answers) throw new SpecError(`Cluster '${peer.name}' does not answer, and '${own.name}' has none of the databases of their pair yet: creating them empty here could leave two main clusters. Apply '${own.name}' when '${peer.name}' answers. Nothing was changed.`);
  if (has(peer, "writable")) return { role: "standby", why: say(own).holds(peer.name) };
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
  sameDatabases(spec, peer);
  // The other way too: a pair without databases on one side only would read its role in two ways.
  const extra = peer.pair.databases.find((name) => !pair.databases.includes(name));
  if (extra) throw new SpecError(`'${extra}' is in the pair of '${peer.name}' and not in the pair of '${spec.name}': both specs list the same databases, in platform and in pair.databases.`);
  return peer;
}

const engineName = (e: Engine | undefined) => (e === "postgres" ? "PostgreSQL" : "MySQL");

/** Each database of this cluster's pair is in the other's, with the same engine. */
function sameDatabases(spec: Spec, peer: Spec): void {
  for (const name of spec.pair!.databases) {
    const mine = engineOf(spec, name);
    const theirs = peer.pair!.databases.includes(name) ? engineOf(peer, name) : undefined;
    if (!theirs) throw new SpecError(`'${name}' is in the pair of '${spec.name}' and not in the pair of '${peer.name}': both specs list the same databases, in platform and in pair.databases.`);
    if (mine !== theirs) throw new SpecError(`'${name}' is ${engineName(mine)} in '${spec.name}' and ${engineName(theirs)} in '${peer.name}': the same engine in both.`);
  }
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

/** Of a pair without databases: where each cluster keeps its role. */
export const ROLE_MARK = { namespace: "kube-system", name: "stardust-pair" } as const;
const ROLE = "stardust.dev/role";
const inMark = ["configmap", ROLE_MARK.name, "-n", ROLE_MARK.namespace];

/** The role mark of a cluster, read as a database of the pair would be. */
async function markState(run: Kubectl): Promise<Side["dbs"][number]> {
  const raw = await run(["get", ...inMark, "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) return { state: "missing" };
  const notes = (JSON.parse(raw) as Notes).metadata?.annotations ?? {};
  const from = notes[TOOK_OVER];
  return { state: notes[ROLE] === "standby" ? "replica" : "writable", ...(from ? { mark: { from, at: notes[TOOK_OVER_AT] ?? "" } } : {}) };
}

/**
 * Writes the role of a cluster of a pair without databases. As the main one
 * after a failover, with the cluster it took over from; as the standby, without
 * it, as a database copied again has none.
 */
export async function markRole(run: Kubectl, role: Role, tookOverFrom?: string, now: Date = new Date()): Promise<void> {
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: ROLE_MARK.name, namespace: ROLE_MARK.namespace, labels: { "app.kubernetes.io/managed-by": "stardust" } } }));
  const marks = tookOverFrom ? [`${TOOK_OVER}=${tookOverFrom}`, `${TOOK_OVER_AT}=${now.toISOString()}`] : role === "standby" ? [`${TOOK_OVER}-`, `${TOOK_OVER_AT}-`] : [];
  await run(["annotate", ...inMark, "--overwrite", `${ROLE}=${role}`, ...marks]);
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
  const appsOnly = !dbs.length;
  const none = appsOnly ? [{ state: "missing" as const }] : dbs.map(() => ({ state: "missing" as const }));
  const run = await io.cluster(spec);
  if (!run) return { name: spec.name, deployed: false, answers: false, dbs: none, appsOnly };
  const answers = await run(["get", "--raw", "/readyz", "--request-timeout=10s"]).then(() => true, () => false);
  if (!answers) return { name: spec.name, deployed: true, answers: false, dbs: none, appsOnly };
  if (appsOnly) return { name: spec.name, deployed: true, answers: true, dbs: [await markState(run)], appsOnly };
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
  const head = `Pair with '${peer.name}': '${r.spec.name}'`;
  if (decision.role === "main") {
    return [
      `${head} is the main cluster (${decision.why}). ${dbs ? `Its ${dbs} accept writes and its apps all run.` : "Its apps all run; apply marks it as the main one."}`,
      ...(decision.warning ? [`Warning: ${decision.warning}`] : []),
    ];
  }
  return [
    `${head} stands by (${decision.why}). apply ${standbyDoes(dbs, peer.name, pair.traffic)}; its apps without a port stay stopped until a failover.`,
    ...(decision.replaces && dbs ? [`apply first deletes ${dbs} of '${r.spec.name}' from before the failover, disks included, and copies them again from '${peer.name}': anything '${r.spec.name}' wrote after the failover is lost. apply refuses to, unless it is given --replace-databases (replaceDatabases: true in the MCP tool).`] : []),
  ];
}

/** What apply of the standby does, in words: follow the databases, or only mark it; and the traffic. */
function standbyDoes(dbs: string, peer: string, traffic: NonNullable<Spec["pair"]>["traffic"]): string {
  const front = traffic ? `puts ${traffic === "cloudflare" ? "Cloudflare" : "the DNS of the witnesses"} in front of both clusters` : "";
  if (dbs) return `follows, in sync, ${dbs} of '${peer}'${front ? `, and ${front}` : ""}`;
  return `marks it as the standby${front ? ` and ${front}` : ""}`;
}
