import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { backupConfig } from "../src/backup.js";
import { clusterSteps, describeClusterSteps } from "../src/cluster-steps.js";
import { afterActivating, pointDnsAtMain, readiness, RESTORED, restoreStep, sendTrafficStep } from "../src/cold.js";
import { backupJobSpec, databaseManifests, keepSchedule, MYSQL } from "../src/mysql.js";
import { planCluster } from "../src/plan-checks.js";
import { listNewest } from "../src/s3.js";
import { parseSpec } from "../src/spec.js";

const base = (name: string, region: string, extra = "") => `name: ${name}
provider: digitalocean
region: ${region}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, loadBalancer: { ports: [{ listen: 443, target: 30443 }, { listen: 80, target: 30080 }] } }]
providers: { digitalocean: { sshKeys: ["1"] } }
${extra}`;
const apps = `apps:
  - { name: web, image: ghcr.io/acme/shop:main, port: 8080, domain: shop.example.com, healthcheck: /up, database: tienda }
  - { name: cola, image: ghcr.io/acme/shop:main, command: [php, artisan, queue:work], database: tienda }`;
const mainText = base("a", "nyc3", `platform: { storage: true, postgres: [{ name: tienda, size: 5 }], mysql: [{ name: ventas, size: 3, backups: hourly }] }\n${apps}`);
const coldText = base("b", "tor1", `platform: { storage: true }\nstandby: { of: a.yaml, databases: [tienda, ventas], cold: true, traffic: { witness: [w.yaml] } }\n${apps}`);
const cold = parseSpec(coldText);
const main = parseSpec(mainText);
const config = backupConfig({
  STARDUST_BACKUP_ENDPOINT: "abc.r2.cloudflarestorage.com", STARDUST_BACKUP_BUCKET: "my-backups",
  STARDUST_BACKUP_ACCESS_KEY: "ACCESSKEY", STARDUST_BACKUP_SECRET_KEY: "SECRETKEY", STARDUST_BACKUP_PASSWORD: "a-long-enough-password",
})!;

/** A folder with both specs, as the user keeps them. */
function folder(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "stardust-cold-"));
  writeFileSync(path.join(dir, "a.yaml"), mainText);
  writeFileSync(path.join(dir, "b.yaml"), coldText);
  return dir;
}

/** The bucket: answers each listing by its prefix, with files written at the times given. */
function bucket(files: Record<string, string[]>, folders: Record<string, string[]> = {}): typeof fetch {
  return (async (url: string | URL) => {
    const prefix = new URL(String(url)).searchParams.get("prefix") ?? "";
    const delimited = new URL(String(url)).searchParams.has("delimiter");
    if (delimited) return new Response(`<R><IsTruncated>false</IsTruncated>${(folders[prefix] ?? []).map((f) => `<CommonPrefixes><Prefix>${prefix}${f}/</Prefix></CommonPrefixes>`).join("")}</R>`);
    const times = files[prefix] ?? [];
    return new Response(`<R><IsTruncated>false</IsTruncated>${times.map((t, i) => `<Contents><Key>${prefix}f${i}</Key><LastModified>${t}</LastModified></Contents>`).join("")}</R>`);
  }) as typeof fetch;
}

test("spec: a cold standby takes the DNS of witnesses, not Cloudflare, and MySQL may be dumped every hour", () => {
  assert.equal(cold.standby?.cold, true);
  assert.equal(main.platform?.mysql[0]?.backups, "hourly");
  assert.equal(parseSpec(base("a", "nyc3", "platform: { storage: true, mysql: [{ name: v }] }")).platform?.mysql[0]?.backups, undefined, "nothing is written that was not given");
  assert.throws(() => parseSpec(base("b", "tor1", `platform: { storage: true }\nstandby: { of: a.yaml, databases: [tienda], cold: true, traffic: cloudflare }\n${apps}`)), /cold standby sends the visitors with the DNS of witnesses/);
  assert.throws(() => parseSpec(base("a", "nyc3", "platform: { storage: true, mysql: [{ name: v, backups: weekly }] }")), /backups/);
});

test("MySQL every hour: dumped at minute 45, and past two days only the dumps of the 03 and 04 hours stay", () => {
  const [, , , cron] = databaseManifests({ name: "ventas", size: 3, backups: "hourly" }, "pw", "root") as any[];
  assert.equal(cron.spec.schedule, MYSQL.hourly);
  const [, , , daily] = databaseManifests({ name: "ventas", size: 3 }, "pw", "root") as any[];
  assert.equal(daily.spec.schedule, MYSQL.schedule);
  const script = (backupJobSpec("ventas") as any).template.spec.containers[0].command[2] as string;
  assert.match(script, /rclone delete --min-age 30d "safe:ventas\/"/);
  assert.match(script, /rclone delete --min-age 2d --exclude "\*t0\[34\]\*" "safe:ventas\/"/);
  assert.equal(script.match(/rclone delete/g)?.length, 2, "the 30 days of every dump, and the hourly ones of other hours");
});

test("MySQL already there: its job is set to the schedule of the spec, and left alone when it already is", async () => {
  const calls: string[] = [];
  const run = (schedule: string) => async (args: string[]) => {
    calls.push(args.join(" "));
    return args[0] === "get" ? schedule : "";
  };
  assert.equal(await keepSchedule({ name: "ventas", size: 3, backups: "hourly" }, run(MYSQL.schedule)), "MySQL 'ventas': now dumped every hour.");
  assert.match(calls.at(-1)!, /^patch cronjob ventas-backup .*"schedule":"45 \* \* \* \*"/);
  assert.match(calls.at(-1)!, /--exclude/, "and the job that drops the old dumps");
  calls.length = 0;
  assert.equal(await keepSchedule({ name: "ventas", size: 3, backups: "hourly" }, run(MYSQL.hourly)), undefined);
  assert.equal(await keepSchedule({ name: "ventas", size: 3 }, run("")), undefined, "a copy not promoted yet has no job");
  assert.ok(calls.every((c) => c.startsWith("get")));
});

test("activating: the main cluster is stopped first, then the databases restored, the apps started and the visitors sent here", () => {
  const steps = clusterSteps(cold, undefined, { dir: "", run: async () => "", opts: {} });
  const ids = steps.map((s) => s.id);
  assert.ok(ids.includes("stop-main") && ids.includes("restore") && ids.includes("traffic"));
  assert.ok(!ids.includes("standby"), "nothing follows the main cluster");
  assert.deepEqual(steps.find((s) => s.id === "restore")!.needs.filter((n) => n === "stop-main"), ["stop-main"]);
  const deploy = steps.find((s) => s.group === "apps" && s.id !== "ingress" && s.id !== "apps-check")!;
  assert.ok(deploy.needs.includes("restore"), "the apps start on the restored databases");
  assert.ok(steps.find((s) => s.id === "traffic")!.needs.some((n) => steps.find((s) => s.id === n)?.group === "apps"));
  const said = describeClusterSteps(cold, undefined).join("\n");
  assert.match(said, /activates a cold standby/);
  assert.doesNotMatch(said, /replace-databases/);
});

test("plan refuses a cold standby unless asked to activate it, and activate refuses one that is not", async () => {
  const dir = folder();
  await assert.rejects(planCluster(cold, dir, true), /cold standby .* activate_plan/s);
  await assert.rejects(planCluster(main, dir, true, true), /not a cold standby/);
});

test("ready: the newest backup of each database and how old it is; not ready without one", async () => {
  const dir = folder();
  const now = new Date("2026-12-08T12:00:00Z");
  const request = bucket({
    "postgres/a/tienda-20261201t000000z/": ["2026-12-08T11:58:00Z", "2026-12-08T10:00:00Z"],
    "mysql/a/ventas/": ["2026-12-08T11:45:00Z"],
  }, { "postgres/a/": ["tienda-20261101t000000z", "tienda-20261201t000000z", "otra-20261201t000000z"] });
  const ok = await readiness(cold, config, dir, { now, request });
  assert.ok(ok.ready);
  assert.match(ok.lines.join("\n"), /PostgreSQL 'tienda': newest change saved 2 min old \(tienda-20261201t000000z\)/);
  assert.match(ok.lines.join("\n"), /MySQL 'ventas': newest dump 15 min old\./);

  const old = await readiness(cold, config, dir, { now, request: bucket({ "postgres/a/tienda-20261201t000000z/": ["2026-12-08T11:58:00Z"], "mysql/a/ventas/": ["2026-12-08T06:00:00Z"] }, { "postgres/a/": ["tienda-20261201t000000z"] }) });
  assert.equal(old.ready, false, "an hourly dump 6 h old means its job does not run");
  assert.match(old.lines.join("\n"), /Older than its schedule/);

  const none = await readiness(cold, config, dir, { now, request: bucket({}, {}) });
  assert.equal(none.ready, false);
  assert.match(none.lines.join("\n"), /no backups of it in the folder of 'a'/);
  await assert.rejects(readiness(main, config, dir), /not a cold standby/);
});

test("listNewest: the newest time of every page, or nothing in an empty folder", async () => {
  assert.equal((await listNewest(config, "x/", bucket({ "x/": ["2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z", "2026-12-02T00:00:00Z"] })))?.toISOString(), "2026-12-03T00:00:00.000Z");
  assert.equal(await listNewest(config, "x/", bucket({})), undefined);
});

test("restore: a database restored before is left, and one whose restore did not end is refused", async () => {
  const dir = folder();
  const secret = (annotations: Record<string, string>) => JSON.stringify({ metadata: { annotations } });
  const run = (state: Record<string, string>) => async (args: string[]) => {
    const line = args.join(" ");
    if (line.startsWith("get deployment barman-cloud")) return "deployment.apps/barman-cloud\n";
    if (line.startsWith("get secret stardust-backups")) return "secret/stardust-backups\n";
    if (line.startsWith("get storageclass stardust")) return "storageclass.storage.k8s.io/stardust\n";
    if (line.startsWith("get secret stardust-mysql-backups")) return "";
    const name = /^get secret (\S+)-app/.exec(line)?.[1];
    if (name) return state[name] ?? "";
    return "";
  };
  const done = { tienda: secret({ [RESTORED]: "a" }), ventas: secret({ [RESTORED]: "a" }) };
  assert.deepEqual(await restoreStep(cold, config, run(done), { baseDir: dir }), [
    "PostgreSQL 'tienda': already restored from 'a'.",
    "MySQL 'ventas': already restored from 'a'.",
  ]);
  await assert.rejects(restoreStep(cold, config, run({ ...done, ventas: secret({}) }), { baseDir: dir }), /'ventas' is in this cluster, but its restore did not end/);
});

test("after activating: the platform the spec needs now, with the dumps every hour kept", () => {
  const lines = afterActivating(cold, main).join("\n");
  assert.match(lines, /take out the standby section and add to platform:/);
  assert.match(lines, /postgres: \[\{ name: tienda, size: 5, instances: 2 \}\]/);
  assert.match(lines, /mysql: \[\{ name: ventas, size: 3, backups: hourly \}\]/);
});

test("DNS while it waits: refused without traffic, and without the main cluster deployed from here", async () => {
  const dir = folder();
  const without = parseSpec(base("b", "tor1", `platform: { storage: true }\nstandby: { of: a.yaml, databases: [tienda], cold: true }\n${apps}`));
  await assert.rejects(pointDnsAtMain(without, dir), /has no standby.traffic/);
  await assert.rejects(pointDnsAtMain(cold, dir), /Cluster 'a' is not deployed from here/);
});

test("activating without domains sends nobody, and asks for no load balancer", async () => {
  const quiet = parseSpec(base("b", "tor1", "platform: { storage: true }\nstandby: { of: a.yaml, databases: [tienda], cold: true }\napps:\n  - { name: web, image: ghcr.io/acme/shop:main, port: 8080, database: tienda }"));
  assert.deepEqual(await sendTrafficStep(quiet, "", { baseDir: folder() }), ["No app has a domain: there are no visitors to send."]);
});

test("the last backup of PostgreSQL ends with its WAL file in the bucket, waiting until it is there", async () => {
  const { archiveNow } = await import("../src/postgres.js");
  let archived = "000000010000000000000008";
  const calls: string[] = [];
  const run = async (args: string[]) => {
    const line = args.join(" ");
    calls.push(line);
    if (line.includes("currentPrimary")) return "tienda-1";
    if (line.includes("pg_switch_wal")) return "000000010000000000000009\n";
    if (line.includes("pg_stat_archiver")) {
      const now = archived;
      archived = "000000010000000000000009";
      return `${now}\n`;
    }
    return "";
  };
  assert.equal(await archiveNow("tienda", run, { sleep: async () => {} }), "000000010000000000000009");
  assert.equal(calls.filter((c) => c.includes("pg_stat_archiver")).length, 2, "asked again until the bucket had it");
});

test("a restore CloudNativePG gives up on is said at once, with where to read why", async () => {
  const { restoreDatabase } = await import("../src/postgres.js");
  const run = async (args: string[]) => {
    const line = args.join(" ");
    if (line.startsWith("get deployment barman-cloud")) return "deployment.apps/barman-cloud\n";
    if (line.startsWith("wait ")) throw new Error("timed out waiting for the condition");
    if (line.includes("jsonpath={.status.phase}")) return "Cluster is unrecoverable and needs manual intervention|Instance creation failed";
    return "";
  };
  const request = bucket({}, { "postgres/a/": ["tienda-20261201t000000z"] });
  await assert.rejects(
    restoreDatabase(cold, config, { name: "tienda", size: 5, instances: 2, from: "tienda", fromCluster: "a" }, run, { request }),
    /could not be created: Cluster is unrecoverable[\s\S]*WAL ends before end of online backup/,
  );
});
