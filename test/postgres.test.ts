import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { backupConfig } from "../src/backup.js";
import { baseManifests as mysqlManifests } from "../src/mysql.js";
import { archiveName, backupDatabase, baseManifests, checkDatabase, checkMoment, createDatabase, databaseManifests, encryptionKey, ensurePostgres, installPostgres, listArchives, pinRelease, POSTGRES, promoteDatabase, RELEASES, replicateDatabase, restoreDatabase, sourcePatch, storeManifest, SYNC } from "../src/postgres.js";
import { listFolders, signedHeaders } from "../src/s3.js";
import { parseSpec } from "../src/spec.js";

const spec = parseSpec(readFileSync(new URL("../examples/digitalocean-apps.yaml", import.meta.url), "utf8"));
const config = backupConfig({
  STARDUST_BACKUP_ENDPOINT: "nyc3.digitaloceanspaces.com", STARDUST_BACKUP_BUCKET: "my-backups",
  STARDUST_BACKUP_ACCESS_KEY: "ACCESSKEY", STARDUST_BACKUP_SECRET_KEY: "SECRETKEY", STARDUST_BACKUP_PASSWORD: "a-long-enough-password",
})!;
const db = { name: "shop", size: 10, instances: 2 };
const now = () => new Date("2026-12-03T22:15:00.500Z");
const sleep = async () => {};

/** A stand-in cluster with the databases named, where backups end as told. */
function cluster(opts: { databases?: string[]; phase?: string; installed?: boolean; storage?: boolean; sse?: string; certManager?: boolean; pluginFailures?: number } = {}) {
  const calls: string[] = [];
  const applied: any[] = [];
  let failures = opts.pluginFailures ?? 0;
  const run = async (args: string[], stdin?: string) => {
    calls.push(args.join(" "));
    if (args[0] === "apply" && stdin) {
      if (stdin.startsWith("{")) applied.push(...JSON.parse(stdin).items);
      else if (stdin.includes("plugin") && failures-- > 0) throw new Error("x509");
    }
    if (args[0] !== "get") return "";
    if (args[1] === "storageclass") return opts.storage === false ? "" : "storageclass/stardust";
    if (args[1] === "secret") return opts.sse ? Buffer.from(opts.sse).toString("base64") : "";
    if (args[2] === "cert-manager-webhook") return opts.certManager === false ? "" : "deployment/x";
    if (args[2] === "barman-cloud") return opts.installed === false ? "" : "deployment/x";
    if (args[1]!.startsWith("clusters.")) return opts.databases?.includes(args[2]!) ? "cluster/x" : "";
    if (args[1]!.startsWith("backups.")) return JSON.stringify({ status: { phase: opts.phase ?? "completed", error: "no space" } });
    return "";
  };
  return { run, calls, applied };
}

/** A stand-in bucket that answers the listing of folders, two per page. */
function bucket(folders: string[]) {
  const urls: string[] = [];
  const request = (async (url: string) => {
    urls.push(String(url));
    const params = new URL(url).searchParams;
    const start = Number(params.get("continuation-token") ?? 0);
    const page = folders.filter((f) => f.startsWith(params.get("prefix")!)).slice(start, start + 2);
    const more = start + 2 < folders.length;
    return new Response(`<R><IsTruncated>${more}</IsTruncated>${page.map((f) => `<CommonPrefixes><Prefix>${f}</Prefix></CommonPrefixes>`).join("")}${more ? `<NextContinuationToken>${start + 2}</NextContinuationToken>` : ""}</R>`);
  }) as typeof fetch;
  return { request, urls };
}

test("requests to the storage are signed as AWS documents", () => {
  // The same request signed by another implementation of signature version 4.
  const headers = signedHeaders({ ...config, region: "nyc3", accessKey: "AKIDEXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }, "/my-backups/", "list-type=2", new Date("2026-12-03T22:15:00Z"));
  assert.equal(headers["x-amz-date"], "20261203T221500Z");
  assert.match(headers.authorization!, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261203\/nyc3\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=e85f875456ff30b6a298474afea275e85e3412e6c2d989fe367b70bed5737bb0$/);
  assert.equal(headers.host, undefined, "fetch sets it");
  assert.ok(!JSON.stringify(headers).includes("wJalr"));
});

test("the region is never guessed from the host: us-east-1 unless one is given", () => {
  const at = new Date("2026-12-03T22:15:00Z");
  // R2 puts the account where Spaces puts the region; both accept us-east-1, as rclone and the plugin sign.
  for (const endpoint of ["nyc3.digitaloceanspaces.com", "0f3227a26256044f535aba3abd9cfa26.r2.cloudflarestorage.com"]) {
    assert.match(signedHeaders({ ...config, endpoint }, "/b/", "", at).authorization!, /\/20261203\/us-east-1\/s3\/aws4_request,/);
  }
  assert.match(signedHeaders({ ...config, region: "eu-west-1" }, "/b/", "", at).authorization!, /\/eu-west-1\/s3\//);
});

test("a region given reaches the listing, the PostgreSQL backups and the MySQL dumps alike", () => {
  const vars = { STARDUST_BACKUP_ENDPOINT: "s3.eu-west-1.amazonaws.com", STARDUST_BACKUP_BUCKET: "b-1", STARDUST_BACKUP_ACCESS_KEY: "A", STARDUST_BACKUP_SECRET_KEY: "S", STARDUST_BACKUP_PASSWORD: "a-long-enough-password" };
  const withRegion = backupConfig({ ...vars, STARDUST_BACKUP_REGION: "eu-west-1" })!;
  assert.equal(withRegion.region, "eu-west-1");
  const sidecar = (c: typeof config) => JSON.stringify((storeManifest("backups", c, "x", true) as any).spec.instanceSidecarConfiguration.env);
  assert.match(sidecar(withRegion), /"AWS_DEFAULT_REGION","value":"eu-west-1"/);
  const dumpRegion = (c: typeof config) => (mysqlManifests(c, "x")[1] as any).stringData.region;
  assert.equal(dumpRegion(withRegion), "eu-west-1");
  // Unset, nothing is added: the manifests stay as they were for clusters already backed up.
  const without = backupConfig(vars)!;
  assert.equal(without.region, undefined);
  assert.doesNotMatch(sidecar(without), /AWS_DEFAULT_REGION/);
  assert.equal(dumpRegion(without), "us-east-1", "not the first label of the host");
  assert.throws(() => backupConfig({ ...vars, STARDUST_BACKUP_REGION: "https://eu-west-1" }), /STARDUST_BACKUP_REGION/);
  // A region alone is half a configuration, not "no backups".
  assert.throws(() => backupConfig({ STARDUST_BACKUP_REGION: "eu-west-1" }), /missing/);
});

test("folders are listed on every page, and a refusal is an error", async () => {
  const { request, urls } = bucket(["postgres/apps-do/a/", "postgres/apps-do/b/", "postgres/apps-do/c/"]);
  assert.deepEqual(await listFolders(config, "postgres/apps-do/", request, now), ["a", "b", "c"]);
  assert.equal(urls.length, 2);
  const refused = (async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 })) as typeof fetch;
  await assert.rejects(listFolders(config, "postgres/x/", refused, now), /HTTP 403 AccessDenied/);
});

test("the key of the backups only depends on the password, and never changes", () => {
  const key = encryptionKey(config.password);
  assert.equal(Buffer.from(key, "base64").length, 32);
  // Changing it would make every backup unreadable.
  assert.equal(key, encryptionKey("a-long-enough-password"));
  assert.equal(createHash("sha256").update(key).digest("hex").slice(0, 16), "0a625c03870161f6");
  assert.notEqual(key, encryptionKey("a-long-enough-passwore"));
});

test("keys are only in the secret, and every copy carries the encryption key", () => {
  const items = baseManifests(config, "apps-do") as any[];
  assert.doesNotMatch(JSON.stringify(items.filter((i) => i.kind !== "Secret")), /ACCESSKEY|SECRETKEY|a-long-enough/);
  assert.ok(!JSON.stringify(items).includes("a-long-enough"), "the password itself does not go to the cluster");
  const store = items.find((i) => i.kind === "ObjectStore").spec;
  assert.equal(store.configuration.destinationPath, "s3://my-backups/postgres/apps-do");
  assert.deepEqual(store.configuration.s3Credentials.sseCustomerKey, { name: "stardust-backups", key: "sse-key" });
  assert.equal(store.retentionPolicy, "30d");
  assert.equal((storeManifest("from-other", config, "other", false) as any).spec.retentionPolicy, undefined, "another cluster's backups are never deleted");
});

test("a database runs on different nodes, saves every change and can be drained", () => {
  const [c, scheduled] = databaseManifests(db, "shop-20261203t221500z") as any[];
  assert.deepEqual(c.spec.plugins, [{ name: POSTGRES.plugin, isWALArchiver: true, parameters: { barmanObjectName: "backups", serverName: "shop-20261203t221500z" } }]);
  assert.equal(c.spec.affinity.podAntiAffinityType, "required");
  assert.equal(c.spec.enablePDB, true);
  assert.equal(c.spec.storage.storageClass, "stardust", "the disks outlive the database");
  assert.match(c.spec.imageName, /@sha256:[0-9a-f]{64}$/);
  assert.equal(c.spec.externalClusters, undefined);
  // What a replica in another cluster lags, and what is lost with the cluster, at most.
  assert.equal(c.spec.postgresql.parameters.archive_timeout, "60s");
  assert.equal(scheduled.spec.schedule.split(" ").length, 6);
  assert.deepEqual(c.spec.inheritedMetadata.annotations, { "cluster-autoscaler.kubernetes.io/safe-to-evict": "true" }, "or its nodes would never be removed");
  const alone = (databaseManifests({ ...db, instances: 1 }, "x") as any[])[0].spec;
  assert.equal(alone.enablePDB, false);
  assert.equal(alone.inheritedMetadata, undefined, "the autoscaler does not stop it");
});

test("names, sizes and instances are checked", () => {
  assert.doesNotThrow(() => checkDatabase(spec, db));
  for (const name of ["", "Shop", "1shop", "shop-", "a;b", "x".repeat(33)]) assert.throws(() => checkDatabase(spec, { ...db, name }), /--name/);
  for (const size of [0, 1.5, NaN]) assert.throws(() => checkDatabase(spec, { ...db, size }), /--size/);
  assert.throws(() => checkDatabase(spec, { ...db, instances: 0 }), /--instances/);
  assert.throws(() => checkDatabase(spec, { ...db, instances: 3 }), /there are 2/);
});

test("moments need a time zone and cannot be in the future", () => {
  assert.equal(checkMoment("2026-12-03T09:30:00-06:00", now()), "2026-12-03T15:30:00Z");
  assert.equal(checkMoment(undefined, now()), undefined);
  for (const bad of ["2026-12-03", "2026-12-03T15:30:00", "yesterday", "2026-13-03T15:30:00Z"]) assert.throws(() => checkMoment(bad, now()), /time zone/);
  assert.throws(() => checkMoment("2026-12-03T22:16:00Z", now()), /future/);
});

test("manifests that are not the reviewed ones are refused, and images are pinned", () => {
  const secret = Buffer.from("ghcr.io/x/side:1").toString("base64");
  const text = `image: ghcr.io/x/op:1\nvalue: ghcr.io/x/op:1\nkeep: ghcr.io/x/op:1.0\ndata:\n  SIDECAR_IMAGE: |\n    ${secret.slice(0, 10)}\n    ${secret.slice(10)}\nkind: Secret\n`;
  const release = { url: "https://x.example/m.yaml", sha256: createHash("sha256").update(text).digest("hex"), images: { "ghcr.io/x/op:1": "sha256:aa" }, sidecar: { image: "ghcr.io/x/side:1", digest: "sha256:bb" } };
  const out = pinRelease(release, text);
  assert.match(out, /image: ghcr.io\/x\/op:1@sha256:aa\nvalue: ghcr.io\/x\/op:1@sha256:aa\nkeep: ghcr.io\/x\/op:1.0\n/);
  assert.equal(Buffer.from(/SIDECAR_IMAGE: (\S+)/.exec(out)![1]!, "base64").toString(), "ghcr.io/x/side:1@sha256:bb");
  assert.throws(() => pinRelease(release, text + " "), /not the file that was reviewed/);
  assert.throws(() => pinRelease({ ...release, images: { "ghcr.io/x/other:1": "sha256:aa" } }, text), /does not use/);
  assert.throws(() => pinRelease({ ...release, sidecar: { image: "ghcr.io/x/other:1", digest: "d" } }, text), /does not use/);
});

test("installing needs disks and the same password, and changes nothing otherwise", async () => {
  const changed = cluster({ storage: false });
  await assert.rejects(installPostgres(spec, config, changed.run, { sleep }), /Run storage first/);
  const other = cluster({ sse: encryptionKey("another-long-password") });
  await assert.rejects(installPostgres(spec, config, other.run, { sleep }), /not the one the databases/);
  const tampered = cluster();
  await assert.rejects(installPostgres(spec, config, tampered.run, { sleep, request: (async () => new Response("x")) as typeof fetch }), /not the file that was reviewed/);
  for (const c of [changed, other, tampered]) assert.ok(!c.calls.some((x) => x.startsWith("apply")));
});

test("a database is only reported once its first full copy is saved", async () => {
  const good = cluster();
  // It exists from the moment it is applied.
  const databases: string[] = [];
  const run = async (args: string[], stdin?: string) => {
    if (args[0] === "apply" && stdin?.includes('"Cluster"')) databases.push("shop");
    if (args[0] === "get" && args[1]!.startsWith("clusters.")) return databases.includes(args[2]!) ? "cluster/x" : "";
    return good.run(args, stdin);
  };
  assert.match(await createDatabase(spec, db, run, { sleep, now }), /running and backed up/);
  assert.deepEqual(good.applied.map((i) => i.kind), ["Cluster", "ScheduledBackup", "Backup"]);
  await assert.rejects(backupDatabase("shop", cluster({ databases: ["shop"], phase: "failed" }).run, { sleep, now }), /no space/);
  await assert.rejects(backupDatabase("shop", cluster({ databases: ["shop"], phase: "running" }).run, { sleep, now }), /did not end in time/);
  await assert.rejects(backupDatabase("nope", cluster().run, { sleep, now }), /no database 'nope'/);
  const there = cluster({ databases: ["shop"] });
  await assert.rejects(createDatabase(spec, db, there.run, { sleep, now }), /already a database/);
  assert.equal(there.applied.length, 0);
  await assert.rejects(createDatabase(spec, db, cluster({ installed: false }).run, { sleep, now }), /Run postgres first/);
});

const archives = ["shop-20261101t000000z", "shop-20261202t000000z", "shop-eu-20261203t000000z", "other"].map((a) => `postgres/apps-do/${a}/`);

/** Recovers and returns where from. */
async function recovered(req: Partial<Parameters<typeof restoreDatabase>[2]>, folders = archives) {
  const c = cluster();
  const databases: string[] = [];
  const run = async (args: string[], stdin?: string) => {
    if (args[0] === "apply" && stdin?.includes('"Cluster"')) databases.push("copy");
    if (args[0] === "get" && args[1]!.startsWith("clusters.")) return databases.includes(args[2]!) ? "cluster/x" : "";
    return c.run(args, stdin);
  };
  await restoreDatabase(spec, config, { ...db, name: "copy", from: "shop", ...req }, run, { sleep, now, request: bucket(folders).request });
  const made = c.applied.find((i) => i.kind === "Cluster");
  return { applied: c.applied, spec: made.spec, source: made.spec.externalClusters[0].plugin.parameters };
}

test("recovering makes another database, from the newest backups that existed then", async () => {
  const last = await recovered({});
  assert.deepEqual(last.source, { barmanObjectName: "backups", serverName: "shop-20261202t000000z" });
  assert.equal(last.spec.bootstrap.recovery.recoveryTarget, undefined);
  assert.equal(last.spec.plugins[0].parameters.serverName, "copy-20261203t221500z", "its own backups go elsewhere");
  const before = await recovered({ at: "2026-11-15T00:00:00Z" });
  assert.equal(before.source.serverName, "shop-20261101t000000z");
  assert.deepEqual(before.spec.bootstrap.recovery.recoveryTarget, { targetTime: "2026-11-15T00:00:00Z" });
  assert.equal((await recovered({ from: "shop-20261101t000000z" })).source.serverName, "shop-20261101t000000z");
  assert.equal((await recovered({ from: "shop-eu" })).source.serverName, "shop-eu-20261203t000000z");
  await assert.rejects(recovered({ at: "2026-10-01T00:00:00Z" }), /no backups of 'shop' from before/);
  await assert.rejects(recovered({ from: "nope" }), /There are: shop-2026/);
});

test("recovering from another cluster reads its folder and never cleans it", async () => {
  const r = await recovered({ fromCluster: "old" }, ["postgres/old/shop-20261101t000000z/"]);
  assert.equal(r.source.barmanObjectName, "from-old");
  const store = r.applied.find((i) => i.kind === "ObjectStore");
  assert.equal(store.spec.configuration.destinationPath, "s3://my-backups/postgres/old");
  assert.equal(store.spec.retentionPolicy, undefined);
  assert.equal(r.spec.plugins[0].parameters.barmanObjectName, "backups", "it writes to its own");
  await assert.rejects(recovered({ fromCluster: "../x" }), /--from-cluster/);
});

test("only folders of databases are listed", async () => {
  assert.deepEqual(await listArchives(config, "apps-do", { request: bucket(archives).request }), ["shop-20261101t000000z", "shop-20261202t000000z", "shop-eu-20261203t000000z"]);
  assert.equal(archiveName("shop", now()), "shop-20261203t221500z");
});

test("a replica follows the backups of another cluster, and saves its own elsewhere", async () => {
  const c = cluster();
  const databases: string[] = [];
  const run = async (args: string[], stdin?: string) => {
    if (args[0] === "apply" && stdin?.includes('"Cluster"')) databases.push("shop");
    if (args[0] === "get" && args[1]!.startsWith("clusters.")) return databases.includes(args[2]!) ? "cluster/x" : "";
    return c.run(args, stdin);
  };
  const request = bucket(["postgres/old/shop-20261101t000000z/", "postgres/old/shop-20261202t000000z/"]).request;
  const out = await replicateDatabase(spec, config, { ...db, from: "shop", fromCluster: "old" }, run, { sleep, now, request });
  assert.match(out, /replica of 'shop-20261202t000000z'.*\n.*\n.*postgres-promote --name shop --yes/);
  // Waiting for a copy could take forever with the other database idle.
  assert.deepEqual(c.applied.map((i) => i.kind), ["ObjectStore", "Cluster", "ScheduledBackup"]);
  const [store, made, scheduled] = c.applied;
  assert.deepEqual(made.spec.replica, { enabled: true, source: "source" });
  assert.deepEqual(made.spec.externalClusters, [{ name: "source", plugin: { name: POSTGRES.plugin, parameters: { barmanObjectName: "from-old", serverName: "shop-20261202t000000z" } } }]);
  assert.equal(made.spec.externalClusters[0].connectionParameters, undefined, "it never connects to the other cluster");
  assert.equal(made.spec.bootstrap.recovery.recoveryTarget, undefined);
  assert.deepEqual(made.spec.plugins[0].parameters, { barmanObjectName: "backups", serverName: "shop-20261203t221500z" }, "ready to be the main one");
  assert.equal(store.spec.retentionPolicy, undefined, "the other cluster's backups are never deleted");
  assert.equal(scheduled.spec.immediate, true);
  assert.equal((databaseManifests(db, "x") as any[])[1].spec.immediate, undefined);
  for (const fromCluster of [undefined, spec.name]) {
    const same = cluster();
    await assert.rejects(replicateDatabase(spec, config, { ...db, from: "shop", fromCluster }, same.run, { sleep, now, request }), /--from-cluster/);
    assert.equal(same.calls.length, 0);
  }
  await assert.rejects(replicateDatabase(spec, config, { ...db, from: "nope", fromCluster: "old" }, cluster().run, { sleep, now, request }), /no backups of 'nope'/);
});

/** A stand-in replica that stops following some questions after it is told to. */
function replica(opts: { replica?: boolean; answersAfter?: number; backupFailures?: number } = {}) {
  const c = cluster({ databases: ["shop"] });
  let promoted = false;
  let asked = 0;
  let failures = opts.backupFailures ?? 0;
  const run = async (args: string[], stdin?: string) => {
    const line = args.join(" ");
    if (args[0] === "patch") promoted = true;
    if (args[0] === "get" && args[1]?.startsWith("backups.") && failures > 0) {
      failures--;
      c.calls.push(line);
      return JSON.stringify({ status: { phase: "failed", error: "Cannot connect to postgres" } });
    }
    if (line.includes("jsonpath={.spec.replica.enabled}")) return opts.replica === false || promoted ? "" : "true";
    if (line.includes("jsonpath={.status.currentPrimary}")) return "shop-1";
    if (args[0] === "exec") {
      c.calls.push(line);
      if (asked++ === 0) throw new Error("container not found");
      return promoted && asked > (opts.answersAfter ?? 2) ? "f\n" : "t\n";
    }
    return c.run(args, stdin);
  };
  return { ...c, run };
}

test("promoting stops following, waits until it accepts writes and saves a full copy", async () => {
  const r = replica();
  const out = await promoteDatabase("shop", r.run, { sleep, now });
  assert.match(out, /now accepts writes/);
  assert.match(out, /must not be written to again/);
  const patch = r.calls.find((x) => x.startsWith("patch"))!;
  assert.match(patch, /^patch clusters\.postgresql\.cnpg\.io shop -n databases --type=merge -p \{"spec":\{"replica":\{"enabled":false\}\}\}$/);
  const execs = r.calls.filter((x) => x.startsWith("exec"));
  assert.equal(execs.length, 3, "asks again while the instance restarts or still follows");
  assert.match(execs[0]!, /^exec shop-1 -n databases -c postgres -- psql .*pg_is_in_recovery/);
  assert.deepEqual(r.applied.map((i) => i.kind), ["Backup"]);
  assert.ok(r.calls.findIndex((x) => x.startsWith("apply")) > r.calls.lastIndexOf(execs[2]!), "the copy comes after");
});

test("promoting waits for the restarted instances before the copy, and tries the copy again", async () => {
  // Found on DigitalOcean: the copy right after promoting could not connect while the instances restarted.
  const r = replica({ backupFailures: 1 });
  assert.match(await promoteDatabase("shop", r.run, { sleep, now }), /now accepts writes/);
  assert.ok(r.calls.includes("wait clusters.postgresql.cnpg.io/shop -n databases --for=condition=Ready --timeout=10m"));
  assert.ok(r.calls.indexOf("wait clusters.postgresql.cnpg.io/shop -n databases --for=condition=Ready --timeout=10m") < r.calls.findIndex((x) => x.startsWith("apply")));
  assert.deepEqual(r.applied.map((i) => i.kind), ["Backup", "Backup"]);
  await assert.rejects(promoteDatabase("shop", replica({ backupFailures: 3 }).run, { sleep, now }), /The backup of 'shop' failed/);
});

test("promoting refuses what is not a replica, and says so when it does not end", async () => {
  const main = replica({ replica: false });
  await assert.rejects(promoteDatabase("shop", main.run, { sleep, now }), /not a replica/);
  await assert.rejects(promoteDatabase("nope", cluster().run, { sleep, now }), /no database 'nope'/);
  await assert.rejects(promoteDatabase("shop", cluster({ installed: false }).run, { sleep, now }), /Run postgres first/);
  for (const c of [main]) assert.ok(!c.calls.some((x) => x.startsWith("patch") || x.startsWith("apply")));
  const stuck = replica({ answersAfter: Infinity });
  await assert.rejects(promoteDatabase("shop", stuck.run, { sleep, now }), /did not start accepting writes in time/);
  assert.equal(stuck.applied.length, 0);
});

// ---- Against a real API server ----

const kubeconfig = process.env.STARDUST_TEST_KUBECONFIG;

test("the published manifests and ours are accepted by a real API server", { skip: !kubeconfig }, async () => {
  const kubectl = (args: string[], input?: string) =>
    execFileSync(process.env.STARDUST_KUBECTL ?? "kubectl", ["--kubeconfig", kubeconfig!, ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 << 20 });
  const pinned = new Map<string, string>();
  for (const [name, release] of Object.entries(RELEASES)) {
    const text = pinRelease(release, await (await fetch(release.url)).text());
    for (const m of text.matchAll(/image: (ghcr\S+)/g)) assert.match(m[1]!, /@sha256:/);
    pinned.set(name, text);
  }
  // Nothing runs here to answer the webhooks, and there is no cert-manager.
  const only = (text: string) => text.split(/^---$/m).filter((doc) => /^kind: (CustomResourceDefinition|Namespace)$/m.test(doc)).join("---\n");
  kubectl(["apply", "--server-side", "-f", "-"], only(pinned.get("operator")!));
  kubectl(["apply", "--server-side", "-f", "-"], only(pinned.get("plugin")!));
  for (const crd of ["clusters.postgresql.cnpg.io", "backups.postgresql.cnpg.io", "scheduledbackups.postgresql.cnpg.io", "objectstores.barmancloud.cnpg.io"]) kubectl(["wait", `crd/${crd}`, "--for=condition=Established", "--timeout=60s"]);
  const restore = { archive: "shop-20261101t000000z", store: "from-old", at: "2026-11-15T00:00:00Z" };
  const items = [...baseManifests(config, "apps-do"), storeManifest("from-old", config, "old", false), ...databaseManifests(db, "shop-20261203t221500z"), ...databaseManifests({ ...db, name: "copy" }, "copy-20261203t221500z", restore), ...databaseManifests({ ...db, name: "far" }, "far-20261203t221500z", { archive: restore.archive, store: restore.store, follow: true })];
  // A replica in sync with another cluster, and the main database that waits for it.
  const stream = { hosts: ["192.0.2.1", "192.0.2.2"], port: SYNC.port, applicationName: "apps-do-near", caSecret: "near-source-ca", certSecret: "near-source-replication" };
  items.push(...databaseManifests({ ...db, name: "near" }, "near-20261203t221500z", { archive: restore.archive, store: restore.store, follow: true, stream }));
  const main = databaseManifests({ ...db, name: "main" }, "main-20261203t221500z")[0] as any;
  const patch = sourcePatch("main", "apps-do-near") as any;
  items.push({ ...main, spec: { ...main.spec, managed: patch.spec.managed, postgresql: { ...main.spec.postgresql, ...patch.spec.postgresql } } });
  // Fields that do not exist are errors.
  kubectl(["apply", "--validate=strict", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
  assert.equal(JSON.parse(kubectl(["get", "clusters.postgresql.cnpg.io", "copy", "-n", "databases", "-o", "json"])).spec.bootstrap.recovery.recoveryTarget.targetTime, restore.at);
  // Installed again, it keeps the key.
  assert.equal(Buffer.from(kubectl(["get", "secret", "stardust-backups", "-n", "databases", "-o", "jsonpath={.data.sse-key}"]), "base64").toString(), encryptionKey(config.password));
  kubectl(["delete", "namespace", "databases", "--wait=false"]);
});

test("an install of PostgreSQL cut short after its backups plugin is finished, not taken as done", async () => {
  const logs: string[] = [];
  const answers = (secret: string) => async (args: string[]) => {
    if (args.includes("barman-cloud")) return "deployment.apps/barman-cloud";
    if (args[1] === "secret") return secret;
    return ""; // no storage class: installPostgres stops there
  };
  await ensurePostgres(spec, config, answers("secret/stardust-backups"), (m) => logs.push(m));
  assert.deepEqual(logs, [], "plugin and secret: installed");
  await assert.rejects(ensurePostgres(spec, config, answers(""), (m) => logs.push(m)), /Run storage first/);
  assert.deepEqual(logs, ["Installing PostgreSQL"], "plugin without the secret: installs again");
});
