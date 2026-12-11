import assert from "node:assert/strict";
import { tempDir } from "./tmp.js";
import { test } from "node:test";
import { estimate } from "../src/cost.js";
import { encryptionKey } from "../src/postgres.js";
import { applyPlatform, describePlatform, platformNeeds } from "../src/platform.js";
import { parseSpec } from "../src/spec.js";

const PASSWORD = "a long backup password";
const env = {
  STARDUST_CSI_TOKEN: "csi-token",
  STARDUST_BACKUP_ENDPOINT: "nyc3.digitaloceanspaces.com", STARDUST_BACKUP_BUCKET: "backups",
  STARDUST_BACKUP_ACCESS_KEY: "AK", STARDUST_BACKUP_SECRET_KEY: "SK", STARDUST_BACKUP_PASSWORD: PASSWORD,
};

const spec = (platform: string, provider = "digitalocean") => parseSpec(`
name: shop
provider: ${provider}
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
platform: ${platform}`);

/** A cluster with these MySQL and PostgreSQL databases, answering what the installers ask. */
function cluster(opts: { mysql?: string[]; postgres?: string[]; redis?: string[]; operator?: boolean } = {}) {
  const calls: string[] = [];
  const created: string[] = [];
  const list = (names: string[]) => JSON.stringify({ items: names.map((name) => ({ metadata: { name } })) });
  const run = async (args: string[], stdin?: string) => {
    const line = args.join(" ");
    calls.push(line);
    if (stdin) for (const item of JSON.parse(stdin).items ?? [JSON.parse(stdin)]) created.push(`${item.kind}/${item.metadata.name}`);
    if (line.startsWith("get storageclass")) return "storageclass.storage.k8s.io/stardust";
    if (line.startsWith("get crd clusters.postgresql.cnpg.io")) return opts.postgres ? "crd/clusters" : "";
    if (line.startsWith("get statefulsets -n databases -l stardust.dev/mysql")) return list(opts.mysql ?? []);
    if (line.startsWith("get statefulsets -n databases -l stardust.dev/redis")) return list(opts.redis ?? []);
    if (/^get secret [a-z-]+-redis /.test(line)) return JSON.stringify({ data: { "valkey.conf": Buffer.from("maxmemory 201326592\n").toString("base64") } });
    if (line.startsWith("get clusters.postgresql.cnpg.io -n databases")) return list(opts.postgres ?? []);
    const one = /^get clusters\.postgresql\.cnpg\.io ([a-z0-9-]+) /.exec(line);
    if (one) return created.includes(`Cluster/${one[1]}`) ? `cluster/${one[1]}` : "";
    if (line.startsWith("get deployment barman-cloud")) return opts.operator ? "deployment.apps/barman-cloud" : "";
    if (line.startsWith("get secret stardust-mysql-backups") && line.includes("jsonpath")) return "";
    if (line.startsWith("get secret stardust-mysql-backups")) return "secret/stardust-mysql-backups";
    if (line.startsWith("get secret stardust-backups")) return Buffer.from(encryptionKey(PASSWORD)).toString("base64");
    if (line.startsWith("get backups.postgresql.cnpg.io")) return JSON.stringify({ status: { phase: "completed" } });
    return "";
  };
  return { run, calls, created };
}

test("the platform is checked with the rest of the spec", () => {
  const s = spec("{ storage: true, mysql: [{ name: tienda }], postgres: [{ name: blog, size: 5 }] }");
  assert.deepEqual(s.platform, { storage: true, mysql: [{ name: "tienda", size: 10 }], postgres: [{ name: "blog", size: 5, instances: 2 }], redis: [], convex: [] });
  assert.throws(() => spec("{ mysql: [{ name: tienda }] }"), /databases, Redis and Convex need storage: true/);
  assert.throws(() => spec("{ storage: true, mysql: [{ name: x }], postgres: [{ name: x }] }"), /'x' is used twice/);
  assert.throws(() => spec("{ storage: true, postgres: [{ name: blog, instances: 3 }] }"), /3 instances need as many nodes/);
  assert.throws(() => spec("{ storage: true }", "hetzner"), /only available on DigitalOcean/);
  assert.throws(() => spec("{ storage: true, mysql: [{ name: Tienda }] }"), /lowercase/);
  assert.throws(() => spec("{ storage: true, mongo: [] }"), /mongo/);
});

test("plan names what apply installs, and stops early without the variables it needs", () => {
  const s = spec("{ storage: true, mysql: [{ name: tienda, size: 20 }], postgres: [{ name: blog }], redis: [{ name: cola }] }");
  assert.deepEqual(describePlatform(s), ["volumes on DigitalOcean disks", "MySQL 'tienda' (20 GiB)", "PostgreSQL 'blog' (2 x 10 GiB)", "Redis 'cola' (256Mi of memory, 1 GiB of disk)"]);
  assert.equal(platformNeeds(s, env)?.bucket, "backups");
  assert.throws(() => platformNeeds(s, { STARDUST_CSI_TOKEN: "x" }), /STARDUST_BACKUP_/);
  assert.throws(() => platformNeeds(s, {}), /STARDUST_CSI_TOKEN/);
  assert.equal(platformNeeds(spec("{ storage: true }"), { STARDUST_CSI_TOKEN: "x" }), undefined, "volumes alone need no backups");
  assert.equal(platformNeeds(spec("{ storage: true, redis: [{ name: cola }] }"), { STARDUST_CSI_TOKEN: "x" }), undefined, "nor does Redis");
});

test("the cost counts the disks of the databases", () => {
  const lines = estimate(spec("{ storage: true, mysql: [{ name: tienda, size: 20 }], postgres: [{ name: blog, size: 5 }], redis: [{ name: cola, size: 3 }] }")).lines;
  assert.deepEqual(lines.filter((l) => l.item.startsWith("disk")).map((l) => [l.quantity, l.monthly]), [[20, 2], [10, 1], [3, 0.3]]);
});

test("the cost says the bucket of the backups is apart, with the price of Spaces and of R2", () => {
  const notes = estimate(spec("{ storage: true, mysql: [{ name: tienda, size: 20 }], postgres: [{ name: blog, size: 5 }] }")).notes ?? [];
  assert.ok(notes.some((n) => /bucket of the backups of tienda, blog.*Spaces: 5 USD.*R2: free up to 10 GB/.test(n)), notes.join("\n"));
  assert.equal(estimate(spec("{ storage: true, redis: [{ name: cola }] }")).notes, undefined, "Redis has no backups in a bucket");
});

test("the cost of a standby says the disks of its copies are not counted", async () => {
  const { formatEstimate } = await import("../src/cost.js");
  const b = parseSpec(`
name: b
provider: digitalocean
region: tor1
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
platform: { storage: true }
standby: { of: a.yaml, databases: [tienda] }`);
  assert.match(formatEstimate(estimate(b)), /Not included: the disks of the copies of tienda.*a\.yaml/);
  assert.equal(estimate(spec("{ storage: true }")).notes, undefined);
});

test("apply installs in order what is missing, and keeps the databases the spec dropped", async () => {
  const dir = tempDir("stardust-platform-");
  const s = spec("{ storage: true, mysql: [{ name: tienda, size: 20 }, { name: vieja }], postgres: [{ name: blog }], redis: [{ name: cola }, { name: cache }] }");
  const c = cluster({ mysql: ["vieja", "olvidada"], postgres: ["antigua"], redis: ["cache", "suelta"], operator: true });
  const lines = await applyPlatform(s, c.run, { dir, env });
  assert.deepEqual(lines, [
    "Volumes: ready.",
    "MySQL 'tienda': created, 20 GiB.",
    "MySQL 'vieja': already there.",
    "PostgreSQL 'blog': created, 2 x 10 GiB.",
    "Redis 'cola': created, 256Mi of memory, 1 GiB of disk.",
    "Redis 'cache': already there.",
    "Kept, though the spec does not list them: MySQL 'olvidada', PostgreSQL 'antigua', Redis 'suelta'. Delete them by hand if they are no longer needed.",
  ]);
  // The volumes before every database, which may be made at once; nothing deleted.
  const at = (text: string) => c.created.findIndex((k) => k.includes(text));
  for (const db of ["StatefulSet/tienda", "Cluster/blog", "StatefulSet/cola"]) assert.ok(at("csi-do-controller") < at(db), `${db} before the volumes`);
  assert.ok(!c.created.includes("StatefulSet/cache"), "an existing Redis is left alone");
  assert.ok(!c.created.includes("StatefulSet/vieja"), "an existing database is left alone");
  assert.ok(!c.calls.some((l) => l.startsWith("delete")));
  assert.ok(!c.calls.some((l) => l.includes("cnpg-1.")), "the operator was there, so it is not downloaded again");
});

test("the databases of a standby section are not called kept: the standby step handles them", async () => {
  const s = parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
platform: { storage: true }
standby: { of: main.yaml, databases: [tienda] }`);
  const lines = await applyPlatform(s, cluster({ mysql: ["tienda", "olvidada"] }).run, { dir: tempDir("stardust-platform-"), env });
  assert.deepEqual(lines.filter((l) => l.startsWith("Kept")), ["Kept, though the spec does not list them: MySQL 'olvidada'. Delete them by hand if they are no longer needed."]);
});

test("a name taken by the other engine stops before creating anything", async () => {
  const dir = tempDir("stardust-platform-");
  const c = cluster({ postgres: ["tienda"] });
  await assert.rejects(applyPlatform(spec("{ storage: true, mysql: [{ name: tienda }] }"), c.run, { dir, env }), /PostgreSQL database in this cluster/);
  assert.ok(!c.created.includes("StatefulSet/tienda"));
  const r = cluster({ mysql: ["cola"] });
  await assert.rejects(applyPlatform(spec("{ storage: true, redis: [{ name: cola }] }"), r.run, { dir, env }), /'cola' is a MySQL database in this cluster; give the Redis one another name/);
  assert.ok(!r.created.includes("StatefulSet/cola"));
});

test("the instances of a PostgreSQL database that exists follow the spec", async () => {
  const { scaleDatabase } = await import("../src/postgres.js");
  const s = spec("{ storage: true, postgres: [{ name: blog, instances: 2 }] }");
  const fake = (instances: string, follower = "") => {
    const calls: string[] = [];
    const run = async (args: string[]) => {
      calls.push(args.join(" "));
      if (args[0] !== "get") return "";
      return args.at(-1)!.includes("standbyNamesPre") ? follower : instances;
    };
    return { run, calls };
  };
  const up = fake("1");
  assert.match(await scaleDatabase(s, { name: "blog", size: 10, instances: 2 }, up.run), /now 2 instance\(s\); it had 1/);
  const patch = up.calls.find((c) => c.startsWith("patch"))!;
  assert.ok(patch.includes('"instances":2') && patch.includes('"enablePDB":true'), patch);
  assert.ok(up.calls.some((c) => c.startsWith("wait") && c.includes("condition=Ready")));
  const same = fake("2");
  assert.match(await scaleDatabase(s, { name: "blog", size: 10, instances: 2 }, same.run), /already there/);
  assert.ok(same.calls.every((c) => c.startsWith("get")), "nothing changes when it has them");
  // A standby cluster waits for each write: with one instance, losing it would stop the main.
  await assert.rejects(scaleDatabase(s, { name: "blog", size: 10, instances: 1 }, fake("2", "shop-b-blog").run), /followed by a standby cluster \(shop-b-blog\)/);
  await assert.rejects(scaleDatabase(s, { name: "blog", size: 10, instances: 4 }, fake("2").run), /needs as many nodes/);
});

test("apps and platform on their own leave their section, and only it, in the applied spec", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const os = await import("node:os");
  const nodePath = await import("node:path");
  const { loadApplied, saveApplied, saveAppliedSection } = await import("../src/engine.js");
  const dir = await mkdtemp(nodePath.join(os.tmpdir(), "stardust-applied-"));
  const before = spec("{ storage: true, postgres: [{ name: blog, instances: 1 }] }");
  await saveApplied(before, dir);
  const after = spec("{ storage: true, postgres: [{ name: blog, instances: 2 }] }");
  await saveAppliedSection({ ...after, region: "sfo3" }, dir, "platform");
  const applied = (await loadApplied(dir))!;
  assert.equal(applied.platform!.postgres[0]!.instances, 2);
  assert.equal(applied.region, before.region, "the machines are still those of the last apply");
  await saveAppliedSection({ ...after, platform: undefined }, dir, "platform");
  assert.equal((await loadApplied(dir))!.platform, undefined, "a section taken out of the spec leaves the applied one too");
  await saveAppliedSection(after, await mkdtemp(nodePath.join(os.tmpdir(), "stardust-applied-")), "apps");
});

test("a database that exists without a full copy gets one; one that has it is left alone", async () => {
  const { ensureBackedUp } = await import("../src/postgres.js");
  const fake = (backups: { cluster: string; phase: string }[]) => {
    const calls: string[] = [];
    const run = async (args: string[], stdin?: string) => {
      calls.push(stdin ? `apply ${JSON.parse(stdin).items[0].kind}` : args.join(" "));
      if (args.join(" ") === "get backups.postgresql.cnpg.io -n databases -o json") return JSON.stringify({ items: backups.map((b) => ({ spec: { cluster: { name: b.cluster } }, status: { phase: b.phase } })) });
      if (args[0] === "get" && args[1] === "backups.postgresql.cnpg.io") return JSON.stringify({ status: { phase: "completed" } });
      if (args[0] === "get" && args[1] === "deployment") return "deployment.apps/barman-cloud";
      if (args[0] === "get") return "cluster/blog";
      return "";
    };
    return { run, calls };
  };
  // A copy of another database, and one of its own that failed, do not count.
  const none = fake([{ cluster: "otra", phase: "completed" }, { cluster: "blog", phase: "failed" }]);
  assert.deepEqual(await ensureBackedUp("blog", none.run, { sleep: async () => {} }), ["PostgreSQL 'blog': it had no full copy to recover from; saved one now."]);
  assert.ok(none.calls.includes("apply Backup"));
  const has = fake([{ cluster: "blog", phase: "completed" }]);
  assert.deepEqual(await ensureBackedUp("blog", has.run), []);
  assert.ok(!has.calls.includes("apply Backup"));
});
