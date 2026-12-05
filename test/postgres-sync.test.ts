import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { backupConfig } from "../src/backup.js";
import { appCredentials, notAllowed, sourcePatch, SYNC, syncReplica, type Peer } from "../src/postgres.js";
import { parseSpec } from "../src/spec.js";

const spec = parseSpec(readFileSync(new URL("../examples/digitalocean-apps.yaml", import.meta.url), "utf8"));
const config = backupConfig({
  STARDUST_BACKUP_ENDPOINT: "nyc3.digitaloceanspaces.com", STARDUST_BACKUP_BUCKET: "my-backups",
  STARDUST_BACKUP_ACCESS_KEY: "ACCESSKEY", STARDUST_BACKUP_SECRET_KEY: "SECRETKEY", STARDUST_BACKUP_PASSWORD: "a-long-enough-password",
})!;
const db = { name: "shop", size: 10, instances: 2 };
const now = () => new Date("2026-12-03T22:15:00.500Z");
const sleep = async () => {};
const CLUSTERS = "clusters.postgresql.cnpg.io";

const b64 = (s: string) => Buffer.from(s).toString("base64");
/** A throwaway self-signed certificate, valid until 2126-11-11T07:23:23Z. */
const CERT = "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSUJqakNDQVRXZ0F3SUJBZ0lVYU4zc2llbkh2T2tmN3M2NG11eWVvVFE2ZzVnd0NnWUlLb1pJemowRUF3SXcKSERFYU1CZ0dBMVVFQXd3UmMzUnlaV0Z0YVc1blgzSmxjR3hwWTJFd0lCY05Nall4TWpBMU1EY3lNekl6V2hnUApNakV5TmpFeE1URXdOekl6TWpOYU1Cd3hHakFZQmdOVkJBTU1FWE4wY21WaGJXbHVaMTl5WlhCc2FXTmhNRmt3CkV3WUhLb1pJemowQ0FRWUlLb1pJemowREFRY0RRZ0FFaWFRdU05cXlCdjEwZWdUc0xsOHlaWXpCUmp0UEVsMUMKM2l2cWpIcU5KeUdTSGk2MUNnK1hTNXBxYlRxZzJvblhmSEY4djlWV1M5SWY0OUlKWUpWcUNxTlRNRkV3SFFZRApWUjBPQkJZRUZFTVh2NFZFTnZsSFpzTXEwNXlmc2FNeEdYMjZNQjhHQTFVZEl3UVlNQmFBRkVNWHY0VkVOdmxIClpzTXEwNXlmc2FNeEdYMjZNQThHQTFVZEV3RUIvd1FGTUFNQkFmOHdDZ1lJS29aSXpqMEVBd0lEUndBd1JBSWcKWXJXdHBtQTVLQU1tWEhFaHgvOWxXejF4Uit2OTl3SUxRWEhmN1EzSFYxSUNJRldFQnkxUHlvZU1VS0hrZDBHUApORlVCb3NQR1FySkloRHRoR2dtRFFLVmsKLS0tLS1FTkQgQ0VSVElGSUNBVEUtLS0tLQo=";
const APP_SECRET = {
  username: b64("app"), password: b64("s3cret"), host: b64("shop-rw"),
  uri: b64("postgresql://app:s3cret@shop-rw.databases:5432/app"),
  "fqdn-uri": b64("postgresql://app:s3cret@shop-rw.databases.svc.cluster.local:5432/app"),
};

/** The cluster that has the database: what the replica asks it, and what it is told. */
function source(opts: { instances?: number; replica?: boolean; connectedAfter?: number } = {}) {
  const calls: string[] = [];
  let asked = 0;
  const run = async (args: string[]) => {
    calls.push(args.join(" "));
    const path = args.find((a) => a.startsWith("jsonpath="))?.slice("jsonpath=".length);
    if (args[0] === "get" && args[1] === "deployment") return "deployment/barman-cloud";
    if (args[0] === "get" && args[1] === "secret") {
      if (args[2] === "shop-app") return JSON.stringify({ type: "kubernetes.io/basic-auth", data: APP_SECRET });
      return JSON.stringify({ data: args[2] === "shop-ca" ? { "ca.crt": "Q0E=", "ca.key": "S0VZ" } : { "tls.crt": CERT, "tls.key": "S0VZ" } });
    }
    if (args[0] === "get" && path) {
      const fields: Record<string, string> = { "{.metadata.name}": "shop", "{.spec.replica.enabled}": opts.replica ? "true" : "", "{.spec.instances}": String(opts.instances ?? 2), "{.status.currentPrimary}": "shop-1" };
      return fields[path] ?? "";
    }
    if (args[0] === "exec") return ++asked > (opts.connectedAfter ?? 1) ? "streaming sync\n" : "startup potential\n";
    return "";
  };
  return { run, calls };
}

/** The cluster where the replica goes. `replica` describes a database `shop` already there. */
function target(replica?: { enabled: string; host: string }) {
  const calls: string[] = [];
  const applied: any[] = [];
  const run = async (args: string[], stdin?: string) => {
    calls.push(args.join(" "));
    if (args[0] === "apply" && stdin) applied.push(...JSON.parse(stdin).items);
    if (args[0] !== "get") return "";
    if (args[1] === "deployment") return "deployment/barman-cloud";
    if (args[1] === CLUSTERS) {
      if (!replica) return "";
      const path = args.find((a) => a.startsWith("jsonpath="));
      if (!path) return "cluster/shop";
      return path.includes("replica") ? replica.enabled : replica.host;
    }
    return "";
  };
  return { run, calls, applied };
}

/** A bucket with one database of the other cluster backed up. */
const request = (async () => new Response("<R><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>postgres/old/shop-20261101t000000z/</Prefix></CommonPrefixes></R>")) as typeof fetch;

const other = parseSpec(`name: old
provider: digitalocean
region: nyc1
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
providers: { digitalocean: { sshKeys: ["1"] } }
inbound: [{ port: ${SYNC.port}, from: ["198.51.100.0/24"] }]
`);
const mine = ["198.51.100.4", "198.51.100.5"];
const peer = (run: Peer["run"], applied = other): Peer => ({ spec: other, applied, addresses: ["192.0.2.1", "192.0.2.2"], run });

test("a replica in sync gets the certificates, and the other database waits for it before each commit", async () => {
  const there = source({ connectedAfter: 2 });
  const here = target();
  const out = await syncReplica(spec, config, { ...db, from: "shop" }, here.run, peer(there.run), mine, { sleep, now, request });
  assert.match(out, /receives each change as it happens/);
  // The other one: a port on every node, and this replica first in the list it waits for.
  const patch = JSON.parse(there.calls.find((c) => c.startsWith("patch"))!.split(" -p ")[1]!);
  assert.deepEqual(patch, sourcePatch("shop", "apps-do-shop"));
  assert.deepEqual(patch.spec.postgresql.synchronous, { method: "first", number: 1, standbyNamesPre: ["apps-do-shop"] });
  assert.equal(patch.spec.managed.services.additional[0].serviceTemplate.spec.ports[0].nodePort, SYNC.port);
  assert.equal(patch.spec.managed.services.additional[0].selectorType, "rw", "always the main instance, wherever it moves");
  // Here: only the certificates it needs, never the key of the other's authority.
  const secrets = here.applied.filter((o) => o.kind === "Secret");
  assert.deepEqual(secrets.map((s) => [s.metadata.name, Object.keys(s.data)]), [["shop-source-ca", ["ca.crt"]], ["shop-source-replication", ["tls.crt", "tls.key"]], ["shop-app", Object.keys(APP_SECRET)]]);
  // When the copy expires, for the monitor, whose image has no openssl.
  assert.equal(secrets[1]!.metadata.annotations["stardust.dev/expires"], String(Date.UTC(2126, 10, 11, 7, 23, 23) / 1000));
  assert.equal(secrets[0]!.metadata.annotations, undefined);
  // The same password, so the apps here need no change when it is promoted.
  const app = secrets.find((s) => s.metadata.name === "shop-app");
  assert.equal(app.type, "kubernetes.io/basic-auth");
  assert.equal(Buffer.from(app.data.password, "base64").toString(), "s3cret");
  const made = here.applied.find((o) => o.kind === "Cluster");
  assert.deepEqual(made.spec.bootstrap.recovery.secret, { name: "shop-app" });
  assert.deepEqual(made.spec.replica, { enabled: true, source: "source" });
  const ext = made.spec.externalClusters[0];
  assert.equal(ext.plugin.parameters.serverName, "shop-20261101t000000z", "the bucket stays, for when the connection fails");
  assert.deepEqual(ext.connectionParameters, {
    host: "192.0.2.1,192.0.2.2", port: String(SYNC.port), user: "streaming_replica", dbname: "postgres",
    sslmode: "verify-ca", application_name: "apps-do-shop", connect_timeout: "10",
  });
  assert.deepEqual([ext.sslRootCert, ext.sslCert, ext.sslKey], [{ name: "shop-source-ca", key: "ca.crt" }, { name: "shop-source-replication", key: "tls.crt" }, { name: "shop-source-replication", key: "tls.key" }]);
  assert.equal(there.calls.filter((c) => c.startsWith("exec")).length, 3, "it waits until the other one confirms with it");
});

test("nothing is changed in either cluster when the other cannot keep writing, or its firewall is closed", async () => {
  const cases: [ReturnType<typeof source>, typeof other, RegExp][] = [
    [source({ instances: 1 }), other, /has one instance/],
    [source({ replica: true }), other, /itself a replica/],
    [source(), { ...other, inbound: [] }, /inbound:\n {2}- port: 30432\n.*\n {4}from: \["198\.51\.100\.4\/32", "198\.51\.100\.5\/32"\]/],
    [source(), { ...other, inbound: [{ port: SYNC.port, from: ["198.51.100.4/32"] }] }, /does not let 198\.51\.100\.5 reach/],
  ];
  for (const [there, applied, expected] of cases) {
    const here = target();
    await assert.rejects(syncReplica(spec, config, { ...db, from: "shop" }, here.run, peer(there.run, applied), mine, { sleep, now, request }), expected);
    assert.ok(!there.calls.some((c) => /^(patch|apply)/.test(c)), String(expected));
    assert.equal(here.applied.length, 0, String(expected));
  }
  await assert.rejects(syncReplica(spec, config, { ...db, from: "shop" }, target().run, { ...peer(source().run), spec }, mine, { sleep }), /another cluster/);
});

test("run again, it renews the certificates and addresses of a replica in sync, and leaves alone one promoted", async () => {
  const there = source();
  const here = target({ enabled: "true", host: "192.0.2.9" });
  await syncReplica(spec, config, { ...db, from: "shop" }, here.run, peer(there.run), mine, { sleep });
  assert.ok(here.calls.some((c) => c.includes('"path":"/spec/externalClusters/0/connectionParameters/host","value":"192.0.2.1,192.0.2.2"')));
  assert.equal(here.applied.filter((o) => o.kind === "Cluster").length, 0, "the database is not created again");
  // The certificates, and the credentials in case the other database's password changed.
  assert.deepEqual(here.applied.filter((o) => o.kind === "Secret").map((s) => s.metadata.name), ["shop-source-ca", "shop-source-replication", "shop-app"]);

  for (const [state, expected] of [[{ enabled: "false", host: "192.0.2.9" }, /not a replica any more/], [{ enabled: "true", host: "" }, /only from the bucket/]] as const) {
    const untouched = source();
    const here2 = target(state);
    await assert.rejects(syncReplica(spec, config, { ...db, from: "shop" }, here2.run, peer(untouched.run), mine, { sleep }), expected);
    assert.ok(!untouched.calls.some((c) => c.startsWith("patch")), "the other one must not wait for it");
    assert.equal(here2.applied.length, 0);
  }
});

test("a replica that never gets in sync says so, and that it goes on from the bucket", async () => {
  await assert.rejects(
    syncReplica(spec, config, { ...db, from: "shop" }, target().run, peer(source({ connectedAfter: 1e9 }).run), mine, { sleep, now, request }),
    /does not wait for it yet \(startup potential\)\. Meanwhile it follows from the bucket, up to 1 minute/,
  );
});

test("the copied credentials point at this database's services, under another name too", () => {
  const copied = appCredentials({ type: "kubernetes.io/basic-auth", data: APP_SECRET }, "shop", "store") as any;
  const text = (k: string) => Buffer.from(copied.data[k], "base64").toString();
  assert.equal(copied.metadata.name, "store-app");
  assert.equal(text("uri"), "postgresql://app:s3cret@store-rw.databases:5432/app");
  assert.equal(text("fqdn-uri"), "postgresql://app:s3cret@store-rw.databases.svc.cluster.local:5432/app");
  assert.equal(text("host"), "store-rw");
  assert.equal(text("password"), "s3cret");
  assert.throws(() => appCredentials({ data: { username: b64("app") } }, "shop", "shop"), /no username or password/);
});

test("the firewall check reads ranges, not only single addresses", () => {
  assert.deepEqual(notAllowed({ ...other, inbound: [{ port: SYNC.port, from: ["198.51.100.0/24"] }, { port: 1234, from: ["192.0.2.0/24"] }] }, SYNC.port, ["198.51.100.4", "192.0.2.1"]), ["192.0.2.1"]);
  assert.deepEqual(notAllowed({ ...other, inbound: [{ port: SYNC.port, from: ["0.0.0.0/0"] }] }, SYNC.port, ["192.0.2.1"]), []);
  assert.deepEqual(notAllowed({ ...other, inbound: undefined }, SYNC.port, ["192.0.2.1"]), ["192.0.2.1"]);
});
