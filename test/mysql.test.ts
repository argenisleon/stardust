import assert from "node:assert/strict";
import { test } from "node:test";
import { databaseEnv, envSecret, parseEnvFile, setAppEnv } from "../src/apps.js";
import { encryptionKey } from "../src/postgres.js";
import { backupDatabase, baseManifests, checkDatabase, createDatabase, databaseManifests, installMysql, listDumps, MYSQL, restoreDatabase, restoreJob } from "../src/mysql.js";
import { listKeys } from "../src/s3.js";
import { parseSpec } from "../src/spec.js";

const config = { endpoint: "nyc3.digitaloceanspaces.com", bucket: "backups", accessKey: "AK", secretKey: "SK", password: "a long backup password" };
const spec = parseSpec("name: shop\nprovider: digitalocean\nregion: nyc3\nadminCidrs: ['203.0.113.7/32']\ncontrolPlane: {}\npools: [{ name: web, count: 2 }]");
const find = (items: any[], kind: string) => items.find((i) => i.kind === kind);
const noSleep = async () => {};

/** A cluster that answers kubectl from a table of `verb kind` → output, and records the calls. */
function cluster(answers: Record<string, string | ((args: string[]) => string)> = {}) {
  const calls: { args: string[]; stdin?: string }[] = [];
  const run = async (args: string[], stdin?: string) => {
    calls.push({ args, stdin });
    const key = Object.keys(answers).find((k) => args.join(" ").startsWith(k));
    const answer = key === undefined ? "" : answers[key]!;
    return typeof answer === "function" ? answer(args) : answer;
  };
  return { run, calls, applied: () => calls.filter((c) => c.stdin).flatMap((c) => JSON.parse(c.stdin!).items) };
}

/** A bucket listing with these keys. */
const bucket = (keys: string[]) => async () => new Response(`<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`);

test("a database has its disk, its address in a secret and a daily dump", () => {
  const items = databaseManifests({ name: "shop", size: 20 }, "pw", "root") as any[];
  assert.deepEqual(items.map((i) => i.kind), ["Secret", "Service", "StatefulSet", "CronJob"]);
  for (const i of items) assert.equal(i.metadata.namespace, "databases");
  const secret = find(items, "Secret").stringData;
  assert.deepEqual(secret, {
    username: "app", password: "pw", dbname: "app", host: "shop.databases.svc.cluster.local", port: "3306",
    uri: "mysql://app:pw@shop.databases.svc.cluster.local:3306/app", "root-password": "root",
  });
  const set = find(items, "StatefulSet").spec;
  assert.equal(set.replicas, 1);
  assert.equal(set.volumeClaimTemplates[0].spec.storageClassName, "stardust");
  assert.equal(set.volumeClaimTemplates[0].spec.resources.requests.storage, "20Gi");
  assert.equal(set.template.spec.securityContext.fsGroup, 999);
  assert.match(set.template.spec.containers[0].image, /^docker\.io\/library\/mysql:8\.4\.\d+@sha256:[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(set).includes("root\""), "passwords come from the secret, not the manifest");

  const job = find(items, "CronJob").spec;
  assert.equal(job.concurrencyPolicy, "Forbid");
  const pod = job.jobTemplate.spec.template.spec;
  const dump = pod.initContainers[0];
  assert.match(dump.command[2], /mysqldump -h shop\.databases\.svc\.cluster\.local -u root --single-transaction/);
  assert.deepEqual(dump.env, [{ name: "MYSQL_PWD", valueFrom: { secretKeyRef: { name: "shop-app", key: "root-password" } } }]);
  const upload = pod.containers[0].command[2];
  // Encrypted into the folder of the cluster, and the old ones only after the new one is saved.
  assert.match(upload, /RCLONE_CONFIG_SAFE_REMOTE="store:\$BUCKET\/mysql\/\$CLUSTER"/);
  assert.ok(upload.indexOf("rclone copyto") < upload.indexOf("rclone delete --min-age 30d \"safe:shop/\""));
  assert.match(upload, /^set -e/);
});

test("setting up MySQL keeps the bucket key and refuses another password", async () => {
  const items = baseManifests(config, "shop") as any[];
  const secret = find(items, "Secret");
  assert.equal(secret.metadata.name, MYSQL.secret);
  assert.deepEqual([secret.stringData.cluster, secret.stringData.region, secret.stringData["crypt-key"]], ["shop", "us-east-1", encryptionKey(config.password)]);
  assert.ok(!JSON.stringify(items).includes(config.password), "only a key made from the password");

  await assert.rejects(installMysql(spec, config, cluster().run), /Run storage first/);
  const other = Buffer.from(encryptionKey("another long password")).toString("base64");
  const changed = cluster({ "get storageclass": "storageclass/stardust", "get secret": other });
  await assert.rejects(installMysql(spec, config, changed.run), /not the one/);
  assert.equal(changed.applied().length, 0);
  const fresh = cluster({ "get storageclass": "storageclass/stardust" });
  assert.match(await installMysql(spec, config, fresh.run), /mysql-create/);
  assert.equal(fresh.applied().length, 2);
});

test("a database is created once, and waits until it runs", async () => {
  assert.throws(() => checkDatabase({ name: "Shop", size: 1 }), /--name/);
  assert.throws(() => checkDatabase({ name: "shop", size: 0 }), /--size/);
  await assert.rejects(createDatabase({ name: "shop", size: 5 }, cluster().run), /Run mysql first/);
  const exists = cluster({ "get secret stardust-mysql-backups": "secret/x", "get statefulset/shop": "secret/shop-app" });
  await assert.rejects(createDatabase({ name: "shop", size: 5 }, exists.run), /already a database/);
  assert.equal(exists.applied().length, 0);
  const c = cluster({ "get secret stardust-mysql-backups": "secret/x" });
  const out = await createDatabase({ name: "shop", size: 5 }, c.run, { password: () => "pw" });
  assert.match(out, /apps-env --name <app> --env-file <file> --database shop/);
  assert.ok(c.calls.some((x) => x.args.join(" ") === "rollout status statefulset/shop -n databases --timeout=15m"));
});

test("a dump now runs the daily job and reports a failure", async () => {
  const at = () => new Date("2026-12-04T10:00:00Z");
  const status = (s: object) => () => JSON.stringify({ status: s });
  const ok = cluster({ "get secret": "secret/x", "get cronjob": "cronjob/shop-backup", "get job": status({ succeeded: 1 }) });
  assert.match(await backupDatabase("shop", ok.run, { now: at, sleep: noSleep }), /Saved/);
  assert.ok(ok.calls.some((x) => x.args.join(" ") === "create job shop-backup-20261204t100000z --from=cronjob/shop-backup -n databases"));
  const bad = cluster({ "get secret": "secret/x", "get cronjob": "cronjob/shop-backup", "get job": status({ failed: 1 }) });
  await assert.rejects(backupDatabase("shop", bad.run, { now: at, sleep: noSleep }), /failed; see kubectl -n databases logs job\/shop-backup-20261204t100000z/);
  await assert.rejects(backupDatabase("shop", cluster({ "get secret": "secret/x" }).run), /no MySQL database 'shop'/);
});

test("the dumps are listed by database and moment, and a restore picks the newest before --at", async () => {
  const keys = ["mysql/shop/shop/20261202t034500z.sql.gz.bin", "mysql/shop/shop/20261203t034500z.sql.gz.bin", "mysql/shop/blog/20261203t034500z.sql.gz.bin", "mysql/shop/notes.txt"];
  const request = bucket(keys) as unknown as typeof fetch;
  assert.deepEqual(await listKeys(config, "mysql/shop/", request), keys.map((k) => k.slice("mysql/shop/".length)));
  assert.deepEqual(await listDumps(config, "shop", { request }), ["shop/20261202t034500z", "blog/20261203t034500z", "shop/20261203t034500z"]);

  const c = cluster({ "get secret stardust-mysql-backups": "secret/x", "get job": () => JSON.stringify({ status: { succeeded: 1 } }) });
  const now = () => new Date("2026-12-04T10:00:00Z");
  const out = await restoreDatabase(spec, config, { name: "shop2", size: 5, from: "shop", at: "2026-12-02T12:00:00Z" }, c.run, { request, now, sleep: noSleep, password: () => "pw" });
  assert.match(out, /'shop\/20261202t034500z'/);
  const job = c.applied().find((i) => i.kind === "Job");
  assert.match(job.spec.template.spec.initContainers[0].command[2], /rclone copyto "safe:shop\/20261202t034500z\.sql\.gz"/);
  assert.match(job.spec.template.spec.containers[0].command[2], /mysql -h shop2\.databases\.svc\.cluster\.local -u root app/);
  await assert.rejects(restoreDatabase(spec, config, { name: "x", size: 5, from: "gone" }, c.run, { request, now }), /no dumps of 'gone'/);

  // From another cluster, its folder.
  const env = (restoreJob("x", "x-restore", "old", "shop/a.sql.gz") as any).spec.template.spec.initContainers[0].env;
  assert.deepEqual(env.find((e: any) => e.name === "CLUSTER"), { name: "CLUSTER", value: "old" });
});

test("an env file is read as Laravel and docker write it", () => {
  const vars = parseEnvFile('﻿# comment\nAPP_NAME="goliiive core"\nexport DEBUG=false\nEMPTY=\nKEY=abc # note\nQUOTED=\'a#b\'\nLINES="a\\nb"\r\nURL=https://x.com/?a=1&b=2\n');
  assert.deepEqual(vars, { APP_NAME: "goliiive core", DEBUG: "false", EMPTY: "", KEY: "abc", QUOTED: "a#b", LINES: "a\nb", URL: "https://x.com/?a=1&b=2" });
  assert.throws(() => parseEnvFile("ok=1\nnot a line"), /Line 2/);
});

test("a database of the cluster reaches the apps as DATABASE_URL and DB_ variables", () => {
  const b64 = (o: Record<string, string>) => JSON.stringify({ data: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Buffer.from(v).toString("base64")])) });
  const mysql = databaseEnv(b64({ username: "app", password: "pw", dbname: "app", host: "shop.databases.svc.cluster.local", port: "3306", uri: "mysql://app:pw@shop.databases.svc.cluster.local:3306/app" }), "databases");
  assert.deepEqual(mysql, { DATABASE_URL: "mysql://app:pw@shop.databases.svc.cluster.local:3306/app", DB_HOST: "shop.databases.svc.cluster.local", DB_PORT: "3306", DB_DATABASE: "app", DB_USERNAME: "app", DB_PASSWORD: "pw" });
  // PostgreSQL gives a name that only works in its own namespace.
  const pg = databaseEnv(b64({ username: "app", password: "pw", dbname: "app", host: "blog-rw", port: "5432", uri: "postgresql://app:pw@blog-rw:5432/app" }), "databases");
  assert.equal(pg.DB_HOST, "blog-rw.databases.svc.cluster.local");
  assert.equal(pg.DATABASE_URL, "postgresql://app:pw@blog-rw.databases.svc.cluster.local:5432/app");
});

test("apps-env replaces each secret without a copy in annotations, and restarts the running apps", async () => {
  const secret = envSecret("web", { A: "1" }) as any;
  assert.deepEqual([secret.metadata.name, secret.metadata.namespace, secret.data.A], ["web-env", "stardust-apps", "MQ=="]);
  const c = cluster({ "get deployment web": "deployment/web" });
  const out = await setAppEnv(["web", "jobs"], { A: "1" }, c.run);
  // The namespace first: the apps may not have been deployed yet.
  assert.equal(JSON.parse(c.calls[0]!.stdin!).kind, "Namespace");
  assert.equal(c.calls[1]!.args.slice(0, 2).join(" "), "apply --server-side");
  assert.deepEqual(JSON.parse(c.calls[1]!.stdin!).items.map((i: any) => i.metadata.name), ["web-env", "jobs-env"]);
  assert.ok(c.calls.some((x) => x.args.join(" ") === "rollout restart deployment/web -n stardust-apps"));
  assert.ok(!c.calls.some((x) => x.args.join(" ").includes("deployment/jobs")));
  assert.match(out, /Restarted web\./);
});
