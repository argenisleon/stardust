import assert from "node:assert/strict";
import { test } from "node:test";
import { appEnvs } from "../src/apps.js";
import { config, createRedis, maxMemory, redisEnv, redisManifests, resizeRedis, secretOf } from "../src/redis.js";
import { databasesOf } from "../src/standby.js";
import { parseSpec } from "../src/spec.js";

const spec = (rest: string) => parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
${rest}`);

const b64 = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Buffer.from(v).toString("base64")]));

test("the spec lists Redis in the platform and points apps at it", () => {
  const s = spec(`platform: { storage: true, redis: [{ name: cola }] }
apps: [{ name: worker, image: ghcr.io/acme/shop, command: [work], redis: cola }]`);
  assert.deepEqual(s.platform!.redis, [{ name: "cola", size: 1, memory: "256Mi" }]);
  assert.equal(s.apps![0]!.redis, "cola");
  assert.throws(() => spec("platform: { redis: [{ name: cola }] }"), /need storage: true/);
  assert.throws(() => spec("platform: { storage: true, mysql: [{ name: cola }], redis: [{ name: cola }] }"), /'cola' is used twice/);
  assert.throws(() => spec("platform: { storage: true, redis: [{ name: cola, memory: 1G }] }"), /256Mi or 1Gi/);
  assert.throws(() => spec(`platform: { storage: true, redis: [{ name: cola }] }
apps: [{ name: worker, image: ghcr.io/acme/shop, command: [work], database: cola }]`), /is a Redis: give it as redis: cola/);
  assert.throws(() => spec(`platform: { storage: true, mysql: [{ name: tienda }] }
apps: [{ name: worker, image: ghcr.io/acme/shop, command: [work], redis: tienda }]`), /is a database: give it as database: tienda/);
});

test("it keeps every job: on its disk, and never evicting to make room", () => {
  assert.equal(maxMemory("256Mi"), 201326592);
  assert.equal(maxMemory("1Gi"), 805306368);
  const conf = config({ name: "cola", size: 1, memory: "256Mi" }, "pw");
  for (const line of ["appendonly yes", "appendfsync everysec", "maxmemory-policy noeviction", "maxmemory 201326592", "requirepass pw", "dir /data"]) assert.ok(conf.split("\n").includes(line), line);

  const [secret, service, set] = redisManifests({ name: "cola", size: 2, memory: "512Mi" }, "pw") as any[];
  assert.equal(secret.metadata.name, "cola-redis");
  assert.equal(secret.stringData.uri, "redis://:pw@cola.databases.svc.cluster.local:6379/0");
  assert.equal(service.spec.selector["stardust.dev/redis"], "cola");
  const c = set.spec.template.spec.containers[0];
  assert.match(c.image, /^docker\.io\/valkey\/valkey:[\d.]+@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(c.args, ["valkey-server", "/etc/valkey/valkey.conf"]);
  assert.ok(!JSON.stringify(c).includes("pw"), "the password is not in the container's command or environment");
  assert.deepEqual(c.resources.limits, { memory: "512Mi" });
  assert.equal(set.spec.volumeClaimTemplates[0].spec.resources.requests.storage, "2Gi");
  assert.equal(set.spec.volumeClaimTemplates[0].spec.storageClassName, "stardust");
});

test("it is created once, and only with disks", async () => {
  const calls: string[] = [];
  const created: string[] = [];
  const make = (has: { storage?: boolean; taken?: boolean }) => async (args: string[], stdin?: string) => {
    calls.push(args.join(" "));
    if (stdin) for (const i of JSON.parse(stdin).items) created.push(`${i.kind}/${i.metadata.name}`);
    if (args[1] === "storageclass") return has.storage ? "storageclass/stardust" : "";
    if (args[1] === "statefulset/cola") return has.taken ? "statefulset.apps/cola" : "";
    return "";
  };
  const r = { name: "cola", size: 1, memory: "256Mi" };
  await assert.rejects(createRedis(r, make({})), /needs disks/);
  await assert.rejects(createRedis(r, make({ storage: true, taken: true })), /already something called 'cola'/);
  assert.deepEqual(created, []);
  await createRedis(r, make({ storage: true }), { password: () => "pw" });
  assert.deepEqual(created, ["Namespace/databases", "Secret/cola-redis", "Service/cola", "StatefulSet/cola"], "the namespace too: Redis may be the only thing in it");
  assert.ok(calls.some((l) => l.startsWith("rollout status statefulset/cola")));
});

test("one that exists gets the memory of the spec, with the same password", async () => {
  const calls: { line: string; stdin?: string }[] = [];
  const conf = config({ name: "cola", size: 1, memory: "256Mi" }, "old-pw");
  const run = async (args: string[], stdin?: string) => {
    calls.push({ line: args.join(" "), stdin });
    return args[1] === "secret" ? JSON.stringify({ data: b64({ password: "old-pw", "valkey.conf": conf }) }) : "";
  };
  assert.equal(await resizeRedis({ name: "cola", size: 1, memory: "256Mi" }, run), "Redis 'cola': already there.");
  assert.equal(calls.length, 1, "the same memory changes nothing");
  assert.match(await resizeRedis({ name: "cola", size: 5, memory: "1Gi" }, run), /now 1Gi of memory/);
  const secret = JSON.parse(calls.find((c) => c.line === "apply -f -")!.stdin!);
  assert.equal(secret.kind, "Secret");
  assert.equal(secret.stringData.password, "old-pw");
  assert.match(secret.stringData["valkey.conf"], /^maxmemory 805306368$/m);
  assert.ok(calls.some((c) => c.line === "set resources statefulset/cola -n databases -c valkey --requests=memory=1Gi --limits=memory=1Gi"));
  assert.ok(calls.at(-1)!.line.startsWith("rollout status statefulset/cola"));
});

test("an app gets how to reach it, and is restarted when it changes", async () => {
  const secret = (version: string) => JSON.stringify({ metadata: { resourceVersion: version }, data: b64({ host: "cola.databases.svc.cluster.local", port: "6379", password: "pw", uri: "redis://:pw@cola.databases.svc.cluster.local:6379/0" }) });
  assert.deepEqual(redisEnv(secret("1")), { REDIS_HOST: "cola.databases.svc.cluster.local", REDIS_PORT: "6379", REDIS_PASSWORD: "pw", REDIS_URL: "redis://:pw@cola.databases.svc.cluster.local:6379/0" });
  assert.throws(() => redisEnv(JSON.stringify({ data: {} })), /has no 'host'/);

  const s = spec(`platform: { storage: true, redis: [{ name: cola }] }
apps: [{ name: worker, image: ghcr.io/acme/shop, command: [work], redis: cola }, { name: web, image: ghcr.io/acme/shop, port: 80 }]`);
  let version = "7";
  const run = async (args: string[]) => (args[1] === "secret" && args[2] === secretOf("cola") ? secret(version) : "");
  const envs = await appEnvs(s.apps!, run);
  assert.deepEqual([...envs.keys()], ["worker"]);
  assert.equal(envs.get("worker")!.vars.REDIS_PASSWORD, "pw");
  assert.equal(envs.get("worker")!.digest, "-cola.r7");
  version = "8";
  assert.equal((await appEnvs(s.apps!, run)).get("worker")!.digest, "-cola.r8");
  await assert.rejects(appEnvs(s.apps!, async () => ""), /uses Redis 'cola', which this cluster does not have\. Add it to platform\.redis/);
});

test("a standby does not copy a Redis of the main cluster: it lists its own", () => {
  const main = spec("platform: { storage: true, redis: [{ name: cola }] }");
  const b = spec("platform: { storage: true }\nstandby: { of: a.yaml, databases: [cola] }");
  assert.throws(() => databasesOf(b, main), /'cola' is a Redis of cluster 'shop': it is not copied/);
  assert.throws(() => spec("platform: { storage: true, redis: [{ name: cola }] }\nstandby: { of: a.yaml, databases: [cola] }"), /also in platform/);
});
