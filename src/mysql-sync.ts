import { createHash, randomBytes } from "node:crypto";
import type { Kubectl } from "./ingress.js";
import { checkDatabase, databaseManifests, hostOf, MYSQL, SOURCE_DIR, type Database } from "./mysql.js";
import { notAllowed, type Peer } from "./postgres.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * A MySQL replica in another cluster that receives each change as it happens.
 *
 * MySQL's own replication, semi-synchronous: the main database confirms a
 * commit once the replica has received it. When the replica does not answer
 * within a few seconds, the main one goes on alone and waits for it again once
 * it is back, so its writes never stop for it.
 *
 * Everything the main database needs is set with SQL and kept with SET
 * PERSIST: it is not restarted. The replica starts as a clone of it, so it has
 * the same users and passwords, and the apps of its cluster need no change
 * when it is promoted.
 */

type Obj = Record<string, unknown>;
type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const MYSQL_SYNC = {
  /** Where the main database answers the replica, on every node of its cluster. */
  port: 30306,
  /** How long a commit waits for the replica before going on without it. */
  timeoutMs: 5_000,
  /** The user the replica connects with, only over TLS. */
  user: "stardust_repl",
  waitSeconds: 600,
};

/** On the replica's StatefulSet: which database it follows, and whether it was cloned already. */
const REPLICA_OF = "stardust.dev/replica-of";
export const CLONED = "stardust.dev/cloned";
export const PROMOTED = "stardust.dev/promoted";

const { namespace } = MYSQL;
const inDb = ["-n", namespace];
const labels = { "app.kubernetes.io/managed-by": "stardust" };
const meta = (name: string) => ({ name, namespace, labels });
const apply = (run: Kubectl, items: Obj[]) => run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));

/** Runs SQL as root in the pod of a database; the password never leaves the pod. */
export function sql(run: Kubectl, db: string, statement: string): Promise<string> {
  return run(["exec", `${db}-0`, ...inDb, "-c", "mysql", "--", "sh", "-c", 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B -e "$1"', "sh", statement])
    .then((out) => out.trim());
}

/** A different server_id on each side, from the cluster and the database. */
export const serverId = (cluster: string, db: string): number => 2 + (createHash("sha256").update(`${cluster}/${db}`).digest().readUInt32BE(0) % 4_000_000_000);

const quote = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;

/**
 * Each change gets an identity, so the replica resumes where it was after any
 * cut. Turned on in the steps MySQL allows on a running server. A clone does
 * not carry it: the replica needs it too.
 */
export const GTID_ON = [
  "SET PERSIST enforce_gtid_consistency = ON",
  "SET @@PERSIST.gtid_mode = IF(@@gtid_mode = 'OFF', 'OFF_PERMISSIVE', @@gtid_mode)",
  "SET @@PERSIST.gtid_mode = IF(@@gtid_mode = 'OFF_PERMISSIVE', 'ON_PERMISSIVE', @@gtid_mode)",
  "SET @@PERSIST.gtid_mode = 'ON'",
];

/** What the main database needs, safe to run again: GTIDs, the plugins, semi-synchronous commits and the user of the replica. */
export function sourceStatements(password: string): string[] {
  const user = `${quote(MYSQL_SYNC.user)}@'%'`;
  return [
    ...GTID_ON,
    "INSTALL PLUGIN clone SONAME 'mysql_clone.so'",
    "INSTALL PLUGIN rpl_semi_sync_source SONAME 'semisync_source.so'",
    "SET PERSIST rpl_semi_sync_source_enabled = ON",
    `SET PERSIST rpl_semi_sync_source_timeout = ${MYSQL_SYNC.timeoutMs}`,
    `CREATE USER IF NOT EXISTS ${user} IDENTIFIED BY ${quote(password)} REQUIRE SSL`,
    `ALTER USER ${user} IDENTIFIED BY ${quote(password)} REQUIRE SSL`,
    `GRANT REPLICATION SLAVE, BACKUP_ADMIN ON *.* TO ${user}`,
  ];
}

/** On the main database: its port on every node, for the replica only (the firewall decides who). */
export function sourceService(db: string): Obj {
  const selector = { "stardust.dev/mysql": db };
  return {
    apiVersion: "v1", kind: "Service", metadata: meta(`${db}-peer`),
    spec: { type: "NodePort", selector, ports: [{ name: "mysql", protocol: "TCP", port: 3306, targetPort: 3306, nodePort: MYSQL_SYNC.port }] },
  };
}

/** How the replica follows: every node of the other cluster, the next one when one fails, only over verified TLS. */
export function replicaStatements(hosts: string[], password: string, id: number): string[] {
  return [
    "STOP REPLICA",
    // Read-only also stops root from installing plugins and editing its tables: off while it is set up.
    "SET GLOBAL super_read_only = OFF",
    `SET PERSIST server_id = ${id}`,
    ...GTID_ON,
    "INSTALL PLUGIN rpl_semi_sync_replica SONAME 'semisync_replica.so'",
    "SET PERSIST rpl_semi_sync_replica_enabled = ON",
    [
      `CHANGE REPLICATION SOURCE TO SOURCE_HOST = ${quote(hosts[0]!)}, SOURCE_PORT = ${MYSQL_SYNC.port}`,
      `SOURCE_USER = ${quote(MYSQL_SYNC.user)}, SOURCE_PASSWORD = ${quote(password)}, SOURCE_AUTO_POSITION = 1`,
      `SOURCE_SSL = 1, SOURCE_SSL_CA = ${quote(`${SOURCE_DIR}/ca.pem`)}`,
      "SOURCE_CONNECTION_AUTO_FAILOVER = 1, SOURCE_CONNECT_RETRY = 10, SOURCE_RETRY_COUNT = 1000000",
    ].join(", "),
    "DELETE FROM mysql.replication_asynchronous_connection_failover",
    ...hosts.map((h, i) => `SELECT asynchronous_connection_failover_add_source('', ${quote(h)}, ${MYSQL_SYNC.port}, '', ${100 - i})`),
    "START REPLICA",
    // Nothing but replication writes here until it is promoted.
    "SET PERSIST super_read_only = ON",
  ];
}

/** Errors that mean "already done" when the statements run again. */
const done = (err: unknown) => /already (exists|installed)/i.test(String((err as Error).message ?? err));
/** gtid_mode = ON waits for the transactions that started without an identity. */
const busy = (err: unknown) => /anonymous/i.test(String((err as Error).message ?? err));

async function runAll(run: Kubectl, db: string, statements: string[], sleep: Sleep = realSleep): Promise<void> {
  for (const s of statements) {
    for (let attempt = 1; ; attempt++) {
      try {
        await sql(run, db, s);
        break;
      } catch (err) {
        if (done(err)) break;
        if (!busy(err) || attempt === 30) throw err;
        await sleep(2_000);
      }
    }
  }
}

export interface MysqlSyncRequest extends Database {
  /** The database of the other cluster. */
  from: string;
}

export interface Options {
  log?: (message: string) => void;
  sleep?: Sleep;
  password?: () => string;
}

/** The other database's secret, for this one: the same users and passwords. */
export function mysqlCredentials(source: { data?: Record<string, string> }, from: string): { password: string; root: string } {
  const data = source.data ?? {};
  const text = (k: string) => (data[k] ? Buffer.from(data[k]!, "base64").toString() : "");
  if (!text("password") || !text("root-password")) throw new SpecError(`Secret ${from}-app of the other cluster has no password or root-password.`);
  return { password: text("password"), root: text("root-password") };
}

/**
 * Creates, or renews, a replica in this cluster of a MySQL database of another
 * cluster, and makes the other one wait for it before confirming each commit.
 */
export async function mysqlSyncReplica(spec: Spec, req: MysqlSyncRequest, run: Kubectl, peer: Peer, ownAddresses: string[], opts: Options = {}): Promise<string> {
  // MySQL takes up to 32 characters for the password of a replication user.
  const { log = () => {}, sleep = realSleep, password = () => randomBytes(16).toString("hex") } = opts;
  if (peer.spec.name === spec.name) throw new SpecError("--from-spec is the spec of another cluster, the one that has the database.");
  checkDatabase(req);
  const installed = async (r: Kubectl) => (await r(["get", "secret", MYSQL.secret, ...inDb, "--ignore-not-found", "-o", "name"])).trim() !== "";
  if (!(await installed(run))) throw new SpecError("MySQL is not set up in this cluster. Run mysql first.");
  if (!(await installed(peer.run))) throw new SpecError(`MySQL is not set up in cluster '${peer.spec.name}'.`);
  if (!(await peer.run(["get", "cronjob", `${req.from}-backup`, ...inDb, "--ignore-not-found", "-o", "name"])).trim()) throw new SpecError(`Cluster '${peer.spec.name}' has no MySQL database '${req.from}'.`);
  const missing = notAllowed(peer.applied, MYSQL_SYNC.port, ownAddresses);
  if (missing.length) {
    throw new SpecError([
      `The firewall of cluster '${peer.spec.name}' does not let ${missing.join(", ")} reach port ${MYSQL_SYNC.port}. In its spec, have:`,
      "inbound:",
      `  - port: ${MYSQL_SYNC.port}`,
      `    note: MySQL replica of ${req.from} in ${spec.name}`,
      `    from: [${ownAddresses.map((ip) => `"${ip}/32"`).join(", ")}]`,
      "Then change that cluster, which keeps running (rollout_plan and rollout_run, or rollout on the command line), and run this again. Nothing was changed.",
    ].join("\n"));
  }
  // How far an earlier run got: a database here marked as a replica of this one, and whether it was cloned.
  const origin = `${peer.spec.name}/${req.from}`;
  const marks = (await run(["get", "statefulset", req.name, ...inDb, "--ignore-not-found", "-o", "jsonpath={.metadata.annotations}"])).trim();
  const exists = marks !== "" || (await run(["get", "statefulset", req.name, ...inDb, "--ignore-not-found", "-o", "name"])).trim() !== "";
  const annotations = marks ? (JSON.parse(marks) as Record<string, string>) : {};
  if (exists && annotations[REPLICA_OF] !== origin) {
    throw new SpecError(`There is already a database '${req.name}', and it is not a replica of '${req.from}' of cluster '${peer.spec.name}'. Nothing was changed.`);
  }
  // A clone that never got to follow is also writable and follows none: only the mark tells them apart.
  if (annotations[PROMOTED] === "true") throw new SpecError(`MySQL database '${req.name}' accepts writes: it was promoted. Nothing was changed.`);
  const renewing = annotations[CLONED] === "true";

  const replPassword = password();
  log(`Preparing '${req.from}' of cluster '${peer.spec.name}': identities of changes, semi-synchronous commits, and a user for the replica`);
  await runAll(peer.run, req.from, sourceStatements(replPassword), sleep);
  await apply(peer.run, [sourceService(req.from)]);
  const ca = (await peer.run(["exec", `${req.from}-0`, ...inDb, "-c", "mysql", "--", "cat", "/var/lib/mysql/ca.pem"])).trim();
  if (!ca.includes("BEGIN CERTIFICATE")) throw new SpecError(`MySQL '${req.from}' of cluster '${peer.spec.name}' has no certificate authority in its data folder.`);
  const creds = mysqlCredentials(JSON.parse(await peer.run(["get", "secret", `${req.from}-app`, ...inDb, "-o", "json"])), req.from);
  await apply(run, [{ apiVersion: "v1", kind: "Secret", metadata: meta(`${req.name}-source`), type: "Opaque", stringData: { "ca.pem": `${ca}\n` } }]);

  if (!renewing) {
    if (!exists) {
      log(`Creating '${req.name}' with the passwords of '${req.from}'`);
      await apply(run, databaseManifests({ name: req.name, size: req.size }, creds.password, creds.root));
      await run(["annotate", "statefulset", req.name, ...inDb, `${REPLICA_OF}=${origin}`]);
      await run(["rollout", "status", `statefulset/${req.name}`, ...inDb, "--timeout=15m"]);
    }
    log(`Cloning '${req.from}' over TLS`);
    const donor = `${peer.addresses[0]}:${MYSQL_SYNC.port}`;
    await runAll(run, req.name, [
      "INSTALL PLUGIN clone SONAME 'mysql_clone.so'",
      `SET GLOBAL clone_valid_donor_list = ${quote(donor)}`,
      `SET GLOBAL clone_ssl_ca = ${quote(`${SOURCE_DIR}/ca.pem`)}`,
    ]);
    try {
      await sql(run, req.name, `CLONE INSTANCE FROM ${quote(MYSQL_SYNC.user)}@${quote(peer.addresses[0]!)}:${MYSQL_SYNC.port} IDENTIFIED BY ${quote(replPassword)} REQUIRE SSL`);
    } catch (err) {
      // Done, but MySQL cannot restart itself without a supervisor: the pod is restarted instead.
      if (!/3707|Restart server failed|not managed by supervisor/i.test(String((err as Error).message))) throw err;
    }
    await run(["delete", "pod", `${req.name}-0`, ...inDb, "--wait=true"]);
    await run(["rollout", "status", `statefulset/${req.name}`, ...inDb, "--timeout=15m"]);
    for (let i = 0; ; i++) {
      if (await sql(run, req.name, "SELECT 1").then(() => true, () => false)) break;
      if (i === 60) throw new SpecError(`'${req.name}' did not start after the clone; see kubectl -n ${namespace} logs ${req.name}-0.`);
      await sleep(5_000);
    }
    // From here on a run again only renews: the data is not cloned again.
    await run(["annotate", "statefulset", req.name, ...inDb, "--overwrite", `${CLONED}=true`]);
  }
  log(`Following '${req.from}'`);
  await runAll(run, req.name, replicaStatements(peer.addresses, replPassword, serverId(spec.name, req.name)), sleep);

  log("Waiting until the main database waits for this replica on each commit");
  // Joined, and with everything the other has. Rpl_semi_sync_source_status is no use here: after
  // going on alone, the other turns it ON again only on its next commit, which may take long.
  const ready = async () => {
    const clients = Number(await sql(peer.run, req.from, "SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME = 'Rpl_semi_sync_source_clients'").catch(() => "0"));
    if (!(clients >= 1)) return false;
    const executed = (await sql(peer.run, req.from, "SELECT @@gtid_executed")).replace(/\\n|\s/g, "");
    return (await sql(run, req.name, `SELECT GTID_SUBSET(${quote(executed)}, @@gtid_executed)`).catch(() => "0")) === "1";
  };
  let joined = false;
  for (let waited = 0; ; waited += 10) {
    joined = await ready().catch(() => false);
    if (joined || waited >= MYSQL_SYNC.waitSeconds) break;
    await sleep(10_000);
  }
  if (!joined) {
    const why = await sql(run, req.name, "SELECT CONCAT(SERVICE_STATE, ' ', LAST_ERROR_MESSAGE) FROM performance_schema.replication_connection_status").catch(() => "");
    throw new SpecError([
      `'${req.name}' was ${renewing ? "renewed" : "created"}, but '${req.from}' does not wait for it yet${why ? ` (${why})` : ""}.`,
      `Check that port ${MYSQL_SYNC.port} of cluster '${peer.spec.name}' is reachable from here.`,
    ].join("\n"));
  }
  return [
    `MySQL database '${req.name}' ${renewing ? "was renewed, and" : `is a replica of '${req.from}' of cluster '${peer.spec.name}', and`} receives each change as it happens.`,
    `'${req.from}' confirms a commit once '${req.name}' has received it; if this cluster does not answer in ${MYSQL_SYNC.timeoutMs / 1000} s, it goes on without it until it is back.`,
    `It has the users and passwords of '${req.from}': the apps here need no change when it is promoted.`,
    `To make it the main one, when the other is lost: mysql-promote --name ${req.name} --yes`,
  ].join("\n");
}

/**
 * Makes a replica the main database: it first applies every change it already
 * received, then stops following and accepts writes. There is no way back.
 */
export async function mysqlPromote(name: string, run: Kubectl): Promise<string> {
  if (!(await run(["get", "statefulset", name, ...inDb, "--ignore-not-found", "-o", "name"])).trim()) throw new SpecError(`There is no MySQL database '${name}'.`);
  if ((await sql(run, name, "SELECT COUNT(*) FROM performance_schema.replication_connection_configuration")) === "0") {
    throw new SpecError(`MySQL database '${name}' follows no other: it already accepts writes. Nothing was changed.`);
  }
  const received = await sql(run, name, "SELECT RECEIVED_TRANSACTION_SET FROM performance_schema.replication_connection_status");
  // Everything received is applied before it stops: what is lost is only what never arrived.
  if (received && (await sql(run, name, `SELECT WAIT_FOR_EXECUTED_GTID_SET(${quote(received.replace(/\\n/g, ""))}, 600)`)) !== "0") {
    throw new SpecError(`'${name}' did not apply what it received within 10 minutes. Nothing was changed; run this again.`);
  }
  await runAll(run, name, [
    "STOP REPLICA",
    "SET PERSIST super_read_only = OFF",
    "SET PERSIST read_only = OFF",
    "RESET REPLICA ALL",
    "DELETE FROM mysql.replication_asynchronous_connection_failover",
    "SET PERSIST rpl_semi_sync_replica_enabled = OFF",
  ]);
  await run(["annotate", "statefulset", name, ...inDb, "--overwrite", `${PROMOTED}=true`]);
  return [
    `MySQL database '${name}' now accepts writes, with the users and passwords it had: the apps of this cluster need no change.`,
    `Its address is in the secret ${name}-app (${hostOf(name)}). It is dumped every day, now in this cluster's folder.`,
    "The database it followed must not be written to again.",
  ].join("\n");
}
