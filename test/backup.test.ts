import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKUP, backupConfig, backupManifests, backupNow, restoreBackup, restoreManifest } from "../src/backup.js";
import { installCanine } from "../src/canine.js";
import { parseSpec } from "../src/spec.js";

const env = {
  STARDUST_BACKUP_ENDPOINT: "nyc3.digitaloceanspaces.com",
  STARDUST_BACKUP_BUCKET: "my-backups",
  STARDUST_BACKUP_ACCESS_KEY: "ACCESSKEY",
  STARDUST_BACKUP_SECRET_KEY: "SECRETKEY",
  STARDUST_BACKUP_PASSWORD: "a-long-enough-password",
};
const spec = parseSpec(`
name: demo
provider: hetzner
region: nbg1
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 1 }
pools:
  - { name: web, count: 2, loadBalancer: { ports: [{ listen: 80, target: 30080 }, { listen: 443, target: 30443 }] } }`);

/** A stand-in cluster: records calls and ends jobs the way the test wants. */
function cluster(result: "Complete" | "Failed" = "Complete", backups = true) {
  const calls: string[] = [];
  const run = async (args: string[], stdin?: string) => {
    calls.push([...args.slice(0, 3), ...args.filter((a) => a.startsWith("--replicas") || a.includes("suspend"))].join(" "));
    if (args[0] === "get" && args[1] === "cronjob") return backups ? `cronjob.batch/${BACKUP.name}` : "";
    if (args[0] === "get" && args[1] === "job") return JSON.stringify({ status: { conditions: [{ type: result, status: "True" }] } });
    if (args[0] === "logs") return "saved canine-20261203T031500Z.dump\n";
    return "";
  };
  return { calls, run };
}

test("backups are optional, but half a configuration is refused", () => {
  assert.equal(backupConfig({}), undefined);
  assert.equal(backupConfig(env)!.bucket, "my-backups");
  assert.throws(() => backupConfig({ ...env, STARDUST_BACKUP_SECRET_KEY: "" }), /missing: STARDUST_BACKUP_SECRET_KEY/);
  assert.throws(() => backupConfig({ ...env, STARDUST_BACKUP_ENDPOINT: "https://x.com" }), /without https/);
  assert.throws(() => backupConfig({ STARDUST_BACKUP_PING_URL: "https://m.example/x" }), /missing/);
  assert.throws(() => backupConfig({ ...env, STARDUST_BACKUP_PING_URL: "http://m.example/x" }), /https/);
  assert.throws(() => backupConfig({ ...env, STARDUST_BACKUP_PASSWORD: "short" }), /at least 16/);
});

test("the keys are only in the secret, and the copy is checked before old ones are deleted", () => {
  const [secret, cron] = backupManifests(backupConfig(env)!, "demo") as any[];
  assert.equal(secret.stringData.RCLONE_CONFIG_CRYPT_REMOTE, "store:my-backups/demo", "each cluster has its own folder");
  assert.doesNotMatch(JSON.stringify(cron), /ACCESSKEY|SECRETKEY|a-long-enough/);
  const pod = cron.spec.jobTemplate.spec.template.spec;
  const [dump, upload] = [...pod.initContainers, ...pod.containers];
  assert.match(dump.command[2], /pg_dump[\s\S]*pg_restore --list/);
  assert.ok(upload.command[2].indexOf("cmp ") < upload.command[2].indexOf("rclone delete"));
  assert.ok(upload.command[2].indexOf("BACKUP_PING_URL") > upload.command[2].indexOf("cmp "), "only a verified backup is reported");
  const [pinged, job] = backupManifests(backupConfig({ ...env, STARDUST_BACKUP_PING_URL: "https://m.example/key" })!, "demo") as any[];
  assert.equal(pinged.stringData.BACKUP_PING_URL, "https://m.example/key");
  assert.ok(!JSON.stringify(job).includes("m.example"));
  for (const c of [dump, upload]) assert.match(c.image, /@sha256:[0-9a-f]{64}$/);
});

test("restore names are validated, and restoring is all or nothing", () => {
  assert.throws(() => restoreManifest("../other"), /--backup/);
  assert.throws(() => restoreManifest("x; rm -rf /"), /--backup/);
  const job = restoreManifest("canine-20261203T031500Z.dump") as any;
  assert.match(job.spec.template.spec.containers[0].command[2], /--single-transaction/);
  assert.equal(job.spec.backoffLimit, 0);
});

test("a restore stops Canine, and starts it again even when it fails", async () => {
  const good = cluster();
  await restoreBackup("latest", good.run, async () => {});
  const order = ["scale deployment canine --replicas=0", "apply -f -", "scale deployment canine --replicas=1"].map((c) => good.calls.indexOf(c));
  assert.ok(order.every((i) => i >= 0) && order[0]! < order[1]! && order[1]! < order[2]!, good.calls.join("\n"));

  const bad = cluster("Failed");
  await assert.rejects(restoreBackup("latest", bad.run, async () => {}), /canine-restore failed/);
  assert.ok(bad.calls.includes("scale deployment canine --replicas=1"));
  assert.ok(bad.calls.at(-1)!.includes('"suspend":false'));

  const none = cluster("Complete", false);
  await assert.rejects(restoreBackup("latest", none.run, async () => {}), /not set up/);
  assert.ok(!none.calls.some((c) => c.startsWith("scale")), "Canine is not stopped when there is nothing to restore from");
});

test("a manual backup runs the scheduled one and reports failures", async () => {
  assert.match(await backupNow(cluster().run, async () => {}, () => 1), /saved canine-/);
  await assert.rejects(backupNow(cluster("Failed").run, async () => {}, () => 1), /failed/);
});

test("installing sets up backups when they are configured, and says so when they are not", async () => {
  const applied: string[] = [];
  const run = async (args: string[], stdin?: string) => {
    if (stdin) applied.push(...JSON.parse(stdin).items.map((i: any) => `${i.kind}/${i.metadata.name}`));
    return "";
  };
  const opts = { run, sleep: async () => {} };
  assert.match(await installCanine(spec, ".", "ops@example.com", { ...opts, backup: backupConfig(env) }), /backed up/);
  assert.ok(applied.includes(`CronJob/${BACKUP.name}`));
  applied.length = 0;
  assert.match(await installCanine(spec, ".", "ops@example.com", opts), /Warning: .*not backed up/);
  assert.ok(!applied.includes(`CronJob/${BACKUP.name}`));
});
