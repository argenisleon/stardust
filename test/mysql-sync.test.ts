import assert from "node:assert/strict";
import { test } from "node:test";
import { MYSQL, SOURCE_DIR } from "../src/mysql.js";
import { MYSQL_SYNC, mysqlPromote, mysqlSyncReplica, replicaStatements, serverId, sourceService, sourceStatements } from "../src/mysql-sync.js";
import type { Peer } from "../src/postgres.js";
import { parseSpec } from "../src/spec.js";

const sleep = async () => {};
const b64 = (s: string) => Buffer.from(s).toString("base64");
const spec = parseSpec(`name: here\nprovider: digitalocean\nregion: tor1\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 2 }]\nproviders: { digitalocean: { sshKeys: ["1"] } }`);
const other = parseSpec(`name: there\nprovider: digitalocean\nregion: nyc3\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 2 }]\nproviders: { digitalocean: { sshKeys: ["1"] } }\ninbound: [{ port: ${MYSQL_SYNC.port}, from: ["198.51.100.0/24"] }]`);
const mine = ["198.51.100.4", "198.51.100.5"];
const statementOf = (args: string[]) => (args[0] === "exec" && args.includes("sh") ? args.at(-1)! : "");

/** The cluster with the main database: what it is asked, and what it is told. */
function source(opts: { joinsAfter?: number; installed?: string[] } = {}) {
  const calls: string[] = [];
  const statements: string[] = [];
  let asked = 0;
  const run = async (args: string[]) => {
    calls.push(args.join(" "));
    const s = statementOf(args);
    if (s) {
      statements.push(s);
      if (/^INSTALL PLUGIN (\w+)/.test(s) && opts.installed?.includes(/^INSTALL PLUGIN (\w+)/.exec(s)![1]!)) throw new Error("ERROR 1968 (HY000): Plugin 'x' is already installed");
      if (s.includes("Rpl_semi_sync_source_clients")) return ++asked > (opts.joinsAfter ?? 1) ? "1\n" : "0\n";
      if (s === "SELECT @@gtid_executed") return "3e11fa47-71ca-11e1-9e33-c80aa9429562:1-12\n";
      return "";
    }
    if (args[0] === "exec") return "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n";
    if (args[0] === "get" && args[1] === "secret" && args[2] === "shop-app") return JSON.stringify({ data: { password: b64("app-pass"), "root-password": b64("root-pass"), uri: b64("mysql://app:app-pass@shop.databases.svc.cluster.local:3306/app") } });
    if (args[0] === "get") return `${args[1]}/x`;
    return "";
  };
  return { run, calls, statements };
}

/** The cluster where the replica goes; `existing` describes a database `shop` already there. */
function target(existing?: { follows: boolean; marks?: Record<string, string>; writable?: boolean }) {
  const calls: string[] = [];
  const statements: string[] = [];
  const applied: any[] = [];
  const run = async (args: string[], stdin?: string) => {
    calls.push(args.join(" "));
    if (args[0] === "apply" && stdin) applied.push(...JSON.parse(stdin).items);
    const s = statementOf(args);
    if (s) {
      statements.push(s);
      if (s.startsWith("CLONE INSTANCE")) throw new Error("ERROR 3707 (HY000): Restart server failed (mysqld is not managed by supervisor process).");
      if (s.includes("replication_connection_configuration")) return existing?.follows === false ? "0" : "1";
      if (s === "SELECT @@super_read_only") return existing?.writable ? "0" : "1";
      // Caught up with the other: what it executed is all here.
      if (s === "SELECT GTID_SUBSET('3e11fa47-71ca-11e1-9e33-c80aa9429562:1-12', @@gtid_executed)") return "1";
      return "";
    }
    if (args[0] === "get" && args[1] === "secret") return `secret/${args[2]}`;
    if (args[0] === "get" && args[1] === "statefulset") {
      if (!existing) return "";
      return args.some((a) => a.includes("annotations")) ? JSON.stringify(existing.marks ?? {}) : "statefulset.apps/shop";
    }
    return "";
  };
  return { run, calls, statements, applied };
}

const peer = (run: Peer["run"], applied = other): Peer => ({ spec: other, applied, addresses: ["192.0.2.1", "192.0.2.2"], run });
const fixed = { sleep, password: () => "repl-pass" };

test("a MySQL replica clones the other database over TLS with its passwords, and the other waits for it on each commit", async () => {
  const there = source({ joinsAfter: 2, installed: ["clone"] });
  const here = target();
  const out = await mysqlSyncReplica(spec, { name: "shop", size: 10, from: "shop" }, here.run, peer(there.run), mine, fixed);
  assert.match(out, /receives each change as it happens/);
  assert.match(out, /need no change when it is promoted/);
  // The other one: settings kept without a restart, and its port for the replica.
  assert.deepEqual(there.statements.slice(0, 11), sourceStatements("repl-pass"));
  assert.ok(!there.calls.some((c) => /rollout restart|delete pod/.test(c)), "the main database is never restarted");
  assert.deepEqual(here.applied.find((o) => o.kind === "Secret" && o.metadata.name === "shop-source").stringData, { "ca.pem": "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n" });
  // Here: the same passwords, so the clone keeps working and the apps need no change.
  const app = here.applied.find((o) => o.kind === "Secret" && o.metadata.name === "shop-app");
  assert.equal(app.stringData.password, "app-pass");
  assert.equal(app.stringData["root-password"], "root-pass");
  const set = here.applied.find((o) => o.kind === "StatefulSet");
  assert.deepEqual(set.spec.template.spec.volumes, [{ name: "source", secret: { secretName: "shop-source", optional: true } }]);
  assert.ok(set.spec.template.spec.containers[0].volumeMounts.some((m: any) => m.mountPath === SOURCE_DIR && m.readOnly));
  // Cloned only from the address it allows, verifying the certificate.
  const clone = here.statements.find((s) => s.startsWith("CLONE INSTANCE"))!;
  assert.equal(clone, `CLONE INSTANCE FROM 'stardust_repl'@'192.0.2.1':${MYSQL_SYNC.port} IDENTIFIED BY 'repl-pass' REQUIRE SSL`);
  assert.ok(here.statements.includes(`SET GLOBAL clone_valid_donor_list = '192.0.2.1:${MYSQL_SYNC.port}'`));
  assert.ok(here.statements.includes(`SET GLOBAL clone_ssl_ca = '${SOURCE_DIR}/ca.pem'`));
  assert.ok(here.calls.includes("delete pod shop-0 -n databases --wait=true"), "restarted to finish the clone");
  const follow = replicaStatements(["192.0.2.1", "192.0.2.2"], "repl-pass", serverId("here", "shop"));
  const from = here.statements.lastIndexOf("STOP REPLICA");
  assert.deepEqual(here.statements.slice(from, from + follow.length), follow);
  // Then it waits until it has everything the other executed.
  assert.ok(here.statements.slice(from + follow.length).some((s) => s.startsWith("SELECT GTID_SUBSET")));
});

test("the replica follows every node of the other cluster over verified TLS, and is read-only once set up", () => {
  const statements = replicaStatements(["192.0.2.1", "192.0.2.2"], "p'w", 7);
  const change = statements.find((s) => s.startsWith("CHANGE REPLICATION SOURCE"))!;
  assert.match(change, /SOURCE_HOST = '192\.0\.2\.1', SOURCE_PORT = 30306/);
  assert.match(change, /SOURCE_PASSWORD = 'p''w'/, "quoted");
  assert.match(change, /SOURCE_AUTO_POSITION = 1/);
  assert.match(change, new RegExp(`SOURCE_SSL = 1, SOURCE_SSL_CA = '${SOURCE_DIR}/ca.pem'`));
  assert.match(change, /SOURCE_CONNECTION_AUTO_FAILOVER = 1/);
  assert.deepEqual(statements.filter((s) => s.includes("failover_add_source")), [
    "SELECT asynchronous_connection_failover_add_source('', '192.0.2.1', 30306, '', 100)",
    "SELECT asynchronous_connection_failover_add_source('', '192.0.2.2', 30306, '', 99)",
  ]);
  assert.equal(statements.indexOf("SET GLOBAL super_read_only = OFF"), 1, "it can be set up again when it is already read-only");
  assert.equal(statements.at(-1), "SET PERSIST super_read_only = ON");
  assert.ok(statements.includes("SET PERSIST rpl_semi_sync_replica_enabled = ON"));
  assert.ok(statements.includes("SET PERSIST server_id = 7"));
  // Found on DigitalOcean: the clone does not carry gtid_mode, and auto position needs it.
  assert.ok(statements.indexOf("SET @@PERSIST.gtid_mode = 'ON'") < statements.findIndex((s) => s.startsWith("CHANGE REPLICATION SOURCE")));
  assert.notEqual(serverId("a", "shop"), serverId("b", "shop"));
  assert.ok(serverId("a", "shop") > 1, "1 is what every database starts with");
});

test("the main database gets identities of changes step by step, semi-synchronous commits with a time limit, and a user that only takes TLS", () => {
  const s = sourceStatements("pw");
  assert.ok(s.indexOf("SET PERSIST enforce_gtid_consistency = ON") < s.findIndex((x) => x.includes("OFF_PERMISSIVE")));
  assert.ok(s.findIndex((x) => x.includes("ON_PERMISSIVE")) < s.indexOf("SET @@PERSIST.gtid_mode = 'ON'"));
  assert.ok(s.includes(`SET PERSIST rpl_semi_sync_source_timeout = ${MYSQL_SYNC.timeoutMs}`));
  assert.ok(s.every((x) => !x.startsWith("CREATE USER") || x.endsWith("REQUIRE SSL")));
  assert.match(s.find((x) => x.startsWith("GRANT"))!, /REPLICATION SLAVE, BACKUP_ADMIN ON \*\.\* TO 'stardust_repl'@'%'/);
  assert.deepEqual((sourceService("shop") as any).spec.ports[0], { name: "mysql", protocol: "TCP", port: 3306, targetPort: 3306, nodePort: MYSQL_SYNC.port });
  assert.deepEqual((sourceService("shop") as any).spec.selector, { "stardust.dev/mysql": "shop" });
});

const marked = { "stardust.dev/replica-of": "there/shop" };
const cloned = { ...marked, "stardust.dev/cloned": "true" };

test("nothing is changed when the other cluster's port is closed, or the database here is another, or was promoted", async () => {
  for (const [applied, existing, expected] of [
    [{ ...other, inbound: [] }, undefined, /inbound:\n {2}- port: 30306/],
    [other, { follows: false }, /not a replica of 'shop' of cluster 'there'/],
    [other, { follows: false, marks: { "stardust.dev/replica-of": "elsewhere/shop" } }, /not a replica of/],
    [other, { follows: false, marks: { ...cloned, "stardust.dev/promoted": "true" }, writable: true }, /it was promoted/],
  ] as const) {
    const there = source();
    const here = target(existing);
    await assert.rejects(mysqlSyncReplica(spec, { name: "shop", size: 10, from: "shop" }, here.run, peer(there.run, applied as any), mine, fixed), expected);
    assert.equal(there.statements.length, 0, String(expected));
    assert.equal(here.applied.length, 0, String(expected));
  }
});

test("run again, it renews the user and addresses without cloning again", async () => {
  const there = source();
  const here = target({ follows: true, marks: cloned });
  await mysqlSyncReplica(spec, { name: "shop", size: 10, from: "shop" }, here.run, peer(there.run), mine, fixed);
  assert.ok(!here.statements.some((s) => s.startsWith("CLONE")));
  assert.ok(!here.applied.some((o) => o.kind === "StatefulSet"));
  assert.ok(here.statements.some((s) => s.startsWith("CHANGE REPLICATION SOURCE")));
});

test("after a run that stopped once cloned, writable and following none, it goes on and follows", async () => {
  // Found on DigitalOcean: this looked like a promoted database.
  const here = target({ follows: false, marks: cloned, writable: true });
  await mysqlSyncReplica(spec, { name: "shop", size: 10, from: "shop" }, here.run, peer(source().run), mine, fixed);
  assert.ok(!here.statements.some((s) => s.startsWith("CLONE")));
  assert.ok(here.statements.some((s) => s.startsWith("CHANGE REPLICATION SOURCE")));
});

test("after a run that stopped before the clone ended, it clones again into the database it made", async () => {
  const here = target({ follows: false, marks: marked });
  await mysqlSyncReplica(spec, { name: "shop", size: 10, from: "shop" }, here.run, peer(source().run), mine, fixed);
  assert.ok(!here.applied.some((o) => o.kind === "StatefulSet"), "not created again");
  assert.ok(here.statements.some((s) => s.startsWith("CLONE INSTANCE")));
  assert.ok(here.calls.includes("annotate statefulset shop -n databases --overwrite stardust.dev/cloned=true"));
});

test("a new replica is marked with what it follows before the clone, and as cloned after it", async () => {
  const here = target();
  await mysqlSyncReplica(spec, { name: "shop", size: 10, from: "shop" }, here.run, peer(source().run), mine, fixed);
  const mark = here.calls.indexOf("annotate statefulset shop -n databases stardust.dev/replica-of=there/shop");
  const clone = here.calls.findIndex((c) => c.includes("CLONE INSTANCE"));
  const done = here.calls.indexOf("annotate statefulset shop -n databases --overwrite stardust.dev/cloned=true");
  assert.ok(mark >= 0 && mark < clone && clone < done);
});

test("a replica that never joins says why", async () => {
  await assert.rejects(
    mysqlSyncReplica(spec, { name: "shop", size: 10, from: "shop" }, target().run, peer(source({ joinsAfter: 1e9 }).run), mine, fixed),
    /does not wait for it yet/,
  );
});

test("promoting applies everything received before it accepts writes, and refuses a database that follows none", async () => {
  const statements: string[] = [];
  const run = async (args: string[]) => {
    const s = statementOf(args);
    statements.push(s);
    if (args[0] === "get") return "statefulset.apps/shop";
    if (s.includes("replication_connection_configuration")) return "1";
    if (s.startsWith("SELECT RECEIVED_TRANSACTION_SET")) return "3e11fa47-71ca-11e1-9e33-c80aa9429562:1-120";
    if (s.startsWith("SELECT WAIT_FOR_EXECUTED_GTID_SET")) return "0";
    return "";
  };
  assert.match(await mysqlPromote("shop", run), /now accepts writes/);
  const wait = statements.findIndex((s) => s.startsWith("SELECT WAIT_FOR_EXECUTED_GTID_SET('3e11fa47-71ca-11e1-9e33-c80aa9429562:1-120', 600)"));
  assert.ok(wait >= 0 && wait < statements.indexOf("STOP REPLICA"), "nothing received is left out");
  assert.ok(statements.indexOf("SET PERSIST super_read_only = OFF") < statements.indexOf("RESET REPLICA ALL"));

  const behind = async (args: string[]) => {
    const s = statementOf(args);
    if (args[0] === "get") return "statefulset.apps/shop";
    if (s.includes("replication_connection_configuration")) return "1";
    if (s.startsWith("SELECT RECEIVED")) return "x:1-5";
    if (s.startsWith("SELECT WAIT")) return "1";
    if (s === "STOP REPLICA") throw new Error("must not stop");
    return "";
  };
  await assert.rejects(mysqlPromote("shop", behind), /did not apply what it received/);
  const none = async (args: string[]) => (args[0] === "get" ? "statefulset.apps/shop" : statementOf(args).includes("replication_connection_configuration") ? "0" : "");
  await assert.rejects(mysqlPromote("shop", none), /already accepts writes/);
  assert.equal(MYSQL.namespace, "databases");
});
