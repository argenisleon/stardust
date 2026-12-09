import assert from "node:assert/strict";
import { test } from "node:test";
import { backupConfig } from "../src/backup.js";
import { CERT_EXPIRES } from "../src/postgres.js";
import { applyStandby, databasesOf, failover, RENEW_DAYS } from "../src/standby.js";
import { parseSpec, type Spec } from "../src/spec.js";
import { ensureTraffic, followAddress, releaseTraffic, switchTraffic } from "../src/traffic/cloudflare.js";
import { releaseCloudflare } from "../src/traffic/release.js";
import { trafficFor } from "../src/traffic/index.js";
import { routesOf } from "../src/traffic/routes.js";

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
const main = parseSpec(base("a", "nyc3", `platform: { storage: true, postgres: [{ name: tienda, size: 5 }], mysql: [{ name: ventas, size: 3 }] }\n${apps}`));
const standby = parseSpec(base("b", "tor1", `platform: { storage: true }\nstandby: { of: a.yaml, databases: [tienda, ventas], traffic: cloudflare }\n${apps}`));
const config = backupConfig({
  STARDUST_BACKUP_ENDPOINT: "nyc3.digitaloceanspaces.com", STARDUST_BACKUP_BUCKET: "my-backups",
  STARDUST_BACKUP_ACCESS_KEY: "ACCESSKEY", STARDUST_BACKUP_SECRET_KEY: "SECRETKEY", STARDUST_BACKUP_PASSWORD: "a-long-enough-password",
})!;
const now = new Date("2026-12-05T12:00:00Z");
const day = 86_400;

test("spec: a standby needs disks, cannot also create its copies empty, and needs a domain for traffic", () => {
  assert.throws(() => parseSpec(base("b", "tor1", "standby: { of: a.yaml, databases: [tienda] }")), /platform.storage: true/);
  assert.throws(() => parseSpec(base("b", "tor1", "platform: { storage: true, postgres: [{ name: tienda }] }\nstandby: { of: a.yaml, databases: [tienda] }")), /also in platform/);
  assert.throws(() => parseSpec(base("b", "tor1", "platform: { storage: true }\nstandby: { of: a.yaml, databases: [tienda], traffic: cloudflare }")), /no app has a domain/);
  assert.throws(() => parseSpec(base("b", "tor1", "platform: { storage: true }\nstandby: { of: /etc/a.yaml, databases: [tienda] }")), /folder of this spec/);
});

test("databasesOf: the engine and size come from the main cluster's platform", () => {
  assert.deepEqual(databasesOf(standby, main), [
    { name: "tienda", engine: "postgres", size: 5, instances: 2 },
    { name: "ventas", engine: "mysql", size: 3, instances: 1 },
  ]);
  const other = parseSpec(base("b", "tor1", "platform: { storage: true }\nstandby: { of: a.yaml, databases: [nada] }"));
  assert.throws(() => databasesOf(other, main), /has no database 'nada'/);
});

/** Cluster B as kubectl sees it. */
function cluster(state: { pg?: "replica" | "promoted"; expires?: number; mysql?: Record<string, string> }) {
  const calls: string[] = [];
  const run = async (args: string[]) => {
    const line = args.join(" ");
    calls.push(line);
    if (line.startsWith("get deployment barman-cloud")) return "deployment.apps/barman-cloud\n";
    // PostgreSQL is installed: without its secret, ensurePostgres installs it again, downloading the
    // operator from the internet, and the test took 5 s or more now and then.
    if (line.startsWith("get secret stardust-backups") && line.includes("-o name")) return "secret/stardust-backups\n";
    if (line.startsWith("get storageclass stardust")) return "storageclass.storage.k8s.io/stardust\n";
    if (line.startsWith("get clusters.postgresql.cnpg.io tienda")) {
      if (!state.pg) return "";
      if (line.includes("-o name")) return "cluster.postgresql.cnpg.io/tienda\n";
      return state.pg === "replica" ? "true" : "false";
    }
    if (line.startsWith("get secret tienda-source-replication")) return JSON.stringify({ metadata: { annotations: state.expires ? { [CERT_EXPIRES]: String(state.expires) } : {} } });
    if (line.startsWith("get statefulset ventas")) {
      if (!state.mysql) return "";
      return line.includes("-o name") ? "statefulset.apps/ventas\n" : JSON.stringify({ metadata: { annotations: state.mysql } });
    }
    if (args[0] === "exec") {
      const sql = args.at(-1)!;
      if (sql.includes("replication_connection_configuration")) return "1\n";
      return "";
    }
    return "";
  };
  return { calls, run };
}

const mainSide = () => {
  const calls: string[] = [];
  return { calls, main: { spec: main, applied: main, addresses: ["198.51.100.1"], run: async (args: string[]) => (calls.push(args.join(" ")), "") } };
};

test("applyStandby: leaves alone copies that follow, with a certificate far from expiring", async () => {
  const b = cluster({ pg: "replica", expires: now.getTime() / 1000 + (RENEW_DAYS + 5) * day, mysql: { "stardust.dev/cloned": "true" } });
  const { main: m } = mainSide();
  const lines = await applyStandby(standby, config, b.run, m, ["203.0.113.9"], { now: () => now });
  assert.deepEqual(lines, ["PostgreSQL 'tienda': follows 'a' in sync.", "MySQL 'ventas': follows 'a' semi-synchronously."]);
  assert.ok(!b.calls.some((c) => c.startsWith("patch") || c.startsWith("delete")), "nothing changed");
  // Found on DigitalOcean: a new standby has no PostgreSQL yet, so its databases are only asked for after.
  const installed = b.calls.findIndex((c) => c.startsWith("get deployment barman-cloud"));
  const asked = b.calls.findIndex((c) => c.startsWith("get clusters.postgresql.cnpg.io tienda"));
  assert.ok(installed >= 0 && installed < asked, "PostgreSQL is checked, and installed if missing, before its databases are read");
});

test("applyStandby: refuses a cluster whose copy was promoted, because it is the main one now", async () => {
  const { main: m } = mainSide();
  await assert.rejects(applyStandby(standby, config, cluster({ pg: "promoted" }).run, m, [], { now: () => now }), /'tienda' of cluster 'b' accepts writes[\s\S]*made this cluster the main one[\s\S]*Nothing was changed/);
  const my = cluster({ pg: "replica", expires: now.getTime() / 1000 + 90 * day, mysql: { "stardust.dev/cloned": "true", "stardust.dev/promoted": "true" } });
  await assert.rejects(applyStandby(standby, config, my.run, m, [], { now: () => now }), /'ventas' of cluster 'b' accepts writes/);
});

test("failover: changes nothing when a copy is missing", async () => {
  const b = cluster({ pg: "replica" });
  const a = mainSide();
  let started = false;
  await assert.rejects(failover(standby, b.run, a.main, { reachable: async () => false, startApps: async () => ((started = true), "") }), /no copy of ventas/);
  assert.equal(started, false);
  assert.deepEqual(a.calls, []);
});

test("failover: stops the main cluster's apps when it answers, then promotes, starts the apps and moves the visitors", async () => {
  const order: string[] = [];
  const onlyMysql = parseSpec(base("b", "tor1", `platform: { storage: true }\nstandby: { of: a.yaml, databases: [ventas], traffic: cloudflare }\n${apps}`));
  const b = cluster({ mysql: { "stardust.dev/cloned": "true" } });
  const a = mainSide();
  const text = await failover(onlyMysql, async (args) => {
    if (args[0] === "annotate") order.push(args.some((x) => x.startsWith("stardust.dev/took-over-from=")) ? `marked ${args.find((x) => x.startsWith("stardust.dev/took-over-from="))}` : "promoted");
    return b.run(args);
  }, a.main, {
    reachable: async () => true,
    startApps: async () => (order.push("apps"), "Running: web, cola"),
    switchTraffic: async () => (order.push("traffic"), ["shop.example.com: only to 'b'."]),
  });
  assert.deepEqual(a.calls, ["delete horizontalpodautoscalers --all -n stardust-apps --ignore-not-found", "scale deployment -n stardust-apps -l stardust.dev/app --replicas=0"]);
  assert.deepEqual(order, ["promoted", "marked stardust.dev/took-over-from=a", "apps", "traffic"]);
  assert.match(text, /its apps were stopped/);
  assert.match(text, /mysql: \[\{ name: ventas, size: 3 \}\]/);
  assert.match(text, /make 'a' stand by for this one[\s\S]*standby: \{ of: <this spec>, databases: \[ventas\], traffic: "cloudflare" \}/);
});

test("failover: when a promotion fails, the apps and the visitors are left as they were", async () => {
  const onlyMysql = parseSpec(base("b", "tor1", `platform: { storage: true }\nstandby: { of: a.yaml, databases: [ventas] }\n${apps}`));
  const b = cluster({ mysql: { "stardust.dev/cloned": "true" } });
  let started = false;
  const failing = async (args: string[]) => {
    if (args[0] === "exec" && args.at(-1) === "STOP REPLICA") throw new Error("ERROR 2013: Lost connection");
    return b.run(args);
  };
  await assert.rejects(failover(onlyMysql, failing, mainSide().main, { reachable: async () => false, startApps: async () => ((started = true), "") }), /Not every database was promoted/);
  assert.equal(started, false);
});

// --- Cloudflare

const lbs = (ip: string) => ({ web: ip });

test("routesOf: both clusters must serve the same domains, from a pool that receives HTTPS", () => {
  const routes = routesOf(main, lbs("192.0.2.1"), standby, lbs("192.0.2.2"));
  assert.deepEqual(routes, { domains: ["shop.example.com"], check: { host: "shop.example.com", path: "/up" }, paths: { "shop.example.com": "/up" }, main: { cluster: "a", address: "192.0.2.1" }, standby: { cluster: "b", address: "192.0.2.2" } });
  const bare = parseSpec(base("a", "nyc3", "platform: { storage: true, postgres: [{ name: tienda }] }"));
  assert.throws(() => routesOf(bare, lbs("192.0.2.1"), standby, lbs("192.0.2.2")), /no app for shop.example.com/);
  assert.throws(() => routesOf(main, {}, standby, lbs("192.0.2.2")), /not known yet/);
});

test("routesOf: every domain of every app goes to the main cluster and follows a failover", () => {
  const many = (name: string, region: string, platform: string) => parseSpec(base(name, region, `${platform}
apps:
  - { name: web, image: ghcr.io/acme/shop:main, port: 8080, domains: [shop.example.com, www.shop.example.com, acme.example.org], healthcheck: /up }
  - { name: blog, image: ghcr.io/acme/blog:main, port: 8080, domain: blog.example.com }`));
  const a = many("a", "nyc3", "platform: { storage: true, postgres: [{ name: tienda, size: 5 }] }");
  const b = many("b", "tor1", "platform: { storage: true }\nstandby: { of: a.yaml, databases: [tienda], traffic: cloudflare }");
  const routes = routesOf(a, lbs("192.0.2.1"), b, lbs("192.0.2.2"));
  assert.deepEqual(routes.domains, ["shop.example.com", "www.shop.example.com", "acme.example.org", "blog.example.com"]);
  assert.deepEqual(routes.check, { host: "shop.example.com", path: "/up" }, "the main domain of the first app");
  assert.deepEqual(routes.paths, { "shop.example.com": "/up", "www.shop.example.com": "/up", "acme.example.org": "/up", "blog.example.com": "/" });
  // The main cluster lacks one domain of the app: refused, so no domain is left out of a failover.
  const fewer = parseSpec(base("a", "nyc3", `platform: { storage: true, postgres: [{ name: tienda, size: 5 }] }
apps: [{ name: web, image: ghcr.io/acme/shop:main, port: 8080, domains: [shop.example.com, www.shop.example.com] }, { name: blog, image: ghcr.io/acme/blog:main, port: 8080, domain: blog.example.com }]`));
  assert.throws(() => routesOf(fewer, lbs("192.0.2.1"), b, lbs("192.0.2.2")), /no app for acme\.example\.org/);
});

/** Cloudflare's API, keeping what was created. `healthy` says what its health checks see of each pool. */
function cloudflareFake(healthy: (poolId: string) => boolean = () => true) {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const store: Record<string, { id: string; [k: string]: unknown }[]> = { monitors: [], pools: [], lbs: [] };
  let n = 0;
  const request = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.cloudflare.com/client/v4", "");
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method: init.method!, path, body });
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }));
    if (path.startsWith("/zones?")) return ok(path.endsWith("page=1") ? [{ id: "z1", name: "example.com" }, { id: "z2", name: "other.org" }] : []);
    if (path === "/zones/z2/load_balancers") return new Response(JSON.stringify({ success: false, errors: [{ message: "Authentication error" }] }), { status: 403 });
    const health = path.match(/\/pools\/([^/]+)\/health$/);
    if (health) return ok({ pool_id: health[1], pop_health: { "Newark, NJ, US": { healthy: healthy(health[1]!) } } });
    const kind = path.includes("/monitors") ? "monitors" : path.includes("/pools") ? "pools" : "lbs";
    const id = path.split("/").at(-1)!;
    if (init.method === "GET") return ok(store[kind]);
    if (init.method === "POST") { const item = { id: `${kind}-${++n}`, ...body }; store[kind]!.push(item); return ok(item); }
    const at = store[kind]!.findIndex((x) => x.id === id);
    if (init.method === "DELETE") { store[kind]!.splice(at, 1); return ok({ id }); }
    Object.assign(store[kind]![at]!, body);
    return ok(store[kind]![at]);
  }) as unknown as typeof fetch;
  const writes = () => calls.filter((c) => c.method !== "GET");
  return { calls, store, request, writes };
}

const cf = { token: "t", account: "0123456789abcdef0123456789abcdef" };

test("ensureTraffic: one pool per cluster, checked over HTTPS, and the domain to the main one first", async () => {
  const fake = cloudflareFake();
  const routes = routesOf(main, lbs("192.0.2.1"), standby, lbs("192.0.2.2"));
  await ensureTraffic(cf, routes, fake.request);
  assert.equal(fake.store.monitors!.length, 2);
  assert.deepEqual(fake.store.monitors![0]!.header, { Host: ["shop.example.com"] });
  assert.equal(fake.store.monitors![0]!.path, "/up");
  assert.deepEqual(fake.store.pools!.map((p) => [p.name, (p.origins as { address: string }[])[0]!.address]), [["stardust_a_b_a", "192.0.2.1"], ["stardust_a_b_b", "192.0.2.2"]]);
  const [lb] = fake.store.lbs!;
  assert.equal(lb!.name, "shop.example.com");
  assert.equal(lb!.proxied, true);
  assert.deepEqual([lb!.default_pools, lb!.fallback_pool], [[fake.store.pools![0]!.id], fake.store.pools![1]!.id]);

  // Again: updated, not duplicated.
  await ensureTraffic(cf, routesOf(main, lbs("192.0.2.9"), standby, lbs("192.0.2.2")), fake.request);
  assert.equal(fake.store.pools!.length, 2);
  assert.equal(fake.store.lbs!.length, 1);
  assert.equal((fake.store.pools![0]!.origins as { address: string }[])[0]!.address, "192.0.2.9");
});

test("switchTraffic: every domain only to the new main cluster, and the old one disabled", async () => {
  const fake = cloudflareFake();
  await ensureTraffic(cf, routesOf(main, lbs("192.0.2.1"), standby, lbs("192.0.2.2")), fake.request);
  const lines = await switchTraffic(cf, ["shop.example.com"], "b", "a", fake.request);
  const [poolA, poolB] = fake.store.pools!;
  assert.deepEqual([fake.store.lbs![0]!.default_pools, fake.store.lbs![0]!.fallback_pool], [[poolB!.id], poolB!.id]);
  assert.equal(poolA!.enabled, false);
  assert.match(lines.join("\n"), /receives no visitors even if it comes back/);
});

test("trafficFor: the Cloudflare balancer, with its account from the environment", async () => {
  const fake = cloudflareFake();
  const traffic = await trafficFor("cloudflare", { env: { STARDUST_CLOUDFLARE_TOKEN: "t", STARDUST_CLOUDFLARE_ACCOUNT: cf.account }, request: fake.request });
  await traffic.ensure(routesOf(main, lbs("192.0.2.1"), standby, lbs("192.0.2.2")));
  assert.match((await traffic.switch(["shop.example.com"], { cluster: "b", address: "192.0.2.2" }, "a")).join(" "), /only to 'b'/);
  await assert.rejects(trafficFor("cloudflare", { env: {} }), /STARDUST_CLOUDFLARE_TOKEN and STARDUST_CLOUDFLARE_ACCOUNT/);
});

test("ensureTraffic: pools of the old name are renamed, not made again, and the domain keeps its balancer", async () => {
  const fake = cloudflareFake();
  fake.store.monitors!.push({ id: "m-old", description: "stardust-a" });
  fake.store.pools!.push({ id: "p-old", name: "stardust-a", enabled: true, monitor: "m-old", origins: [{ name: "a", address: "192.0.2.1" }] });
  fake.store.lbs!.push({ id: "lb-old", name: "shop.example.com", description: "stardust", default_pools: ["p-old"], fallback_pool: "p-old" });
  await ensureTraffic(cf, routesOf(main, lbs("192.0.2.1"), standby, lbs("192.0.2.2")), fake.request);
  assert.deepEqual(fake.store.pools!.map((p) => [p.id, p.name]), [["p-old", "stardust_a_b_a"], ["pools-2", "stardust_a_b_b"]]);
  assert.equal(fake.store.monitors!.find((m) => m.id === "m-old")!.description, "stardust_a_b_a");
  assert.deepEqual(fake.store.lbs!.map((b) => b.id), ["lb-old"]);
});

test("ensureTraffic: a balancer of the domain that stardust did not make is refused, changing nothing", async () => {
  const fake = cloudflareFake();
  fake.store.lbs!.push({ id: "theirs", name: "shop.example.com", description: "made by hand", default_pools: ["x"], fallback_pool: "x" });
  await assert.rejects(ensureTraffic(cf, routesOf(main, lbs("192.0.2.1"), standby, lbs("192.0.2.2")), fake.request), /shop\.example\.com that stardust did not make[\s\S]*Nothing was changed/);
  assert.deepEqual(fake.writes(), []);
});

test("ensureTraffic: a domain no app has any more loses its balancer; another pair's stays", async () => {
  const fake = cloudflareFake();
  const routes = routesOf(main, lbs("192.0.2.1"), standby, lbs("192.0.2.2"));
  await ensureTraffic(cf, { ...routes, domains: ["shop.example.com", "old.example.com"] }, fake.request);
  fake.store.lbs!.push({ id: "other-pair", name: "blog.example.com", description: "stardust", default_pools: ["p-x"], fallback_pool: "p-y" });
  const lines = await ensureTraffic(cf, routes, fake.request);
  assert.deepEqual(fake.store.lbs!.map((b) => b.name), ["shop.example.com", "blog.example.com"]);
  assert.match(lines.join("\n"), /old\.example\.com: no app has it any more/);
});

test("switchTraffic: finds the pools of the old name too", async () => {
  const fake = cloudflareFake();
  fake.store.pools!.push({ id: "pa", name: "stardust-a", enabled: true, origins: [{ name: "a", address: "192.0.2.1" }] }, { id: "pb", name: "stardust-b", enabled: true, origins: [{ name: "b", address: "192.0.2.2" }] });
  fake.store.lbs!.push({ id: "lb", name: "shop.example.com", description: "stardust", default_pools: ["pa"], fallback_pool: "pb" });
  await switchTraffic(cf, ["shop.example.com"], "b", "a", fake.request);
  assert.deepEqual([fake.store.lbs![0]!.default_pools, fake.store.pools![0]!.enabled], [["pb"], false]);
});

/** Both clusters behind the balancer of shop.example.com, as the standby's apply leaves them. */
async function behindCloudflare(healthy?: (poolId: string) => boolean) {
  const fake = cloudflareFake(healthy);
  await ensureTraffic(cf, routesOf(main, lbs("192.0.2.1"), standby, lbs("192.0.2.2")), fake.request);
  fake.calls.length = 0;
  return fake;
}

test("releaseTraffic: destroying the standby leaves the domain on the main cluster, and deletes only its pool", async () => {
  const fake = await behindCloudflare();
  const release = { addresses: ["192.0.2.2"], deployed: async (c: string) => c === "a" };
  const preview = await releaseTraffic(cf, "b", { ...release, apply: false }, fake.request);
  assert.deepEqual(fake.writes(), [], "the preview changes nothing");
  const lines = await releaseTraffic(cf, "b", { ...release, apply: true }, fake.request);
  assert.deepEqual(lines, preview);
  const [poolA] = fake.store.pools!;
  assert.deepEqual(fake.store.pools!.map((p) => p.name), ["stardust_a_b_a"]);
  assert.deepEqual(fake.store.monitors!.map((m) => m.description), ["stardust_a_b_a"]);
  assert.deepEqual([fake.store.lbs![0]!.default_pools, fake.store.lbs![0]!.fallback_pool], [[poolA!.id], poolA!.id]);
  assert.match(lines.join("\n"), /shop\.example\.com: only to 'a' from now on/);
});

test("releaseTraffic: with the other cluster gone too, the balancer and both pools go", async () => {
  const fake = await behindCloudflare(() => false);
  const lines = await releaseTraffic(cf, "b", { addresses: ["192.0.2.2"], deployed: async () => false, apply: true }, fake.request);
  assert.deepEqual([fake.store.lbs!.length, fake.store.pools!.length, fake.store.monitors!.length], [0, 0, 0]);
  assert.match(lines.join("\n"), /no cluster is left to send its visitors to/);
});

test("releaseTraffic: a cluster seen answering keeps the domain even when not deployed from here", async () => {
  const fake = await behindCloudflare(() => true);
  await releaseTraffic(cf, "a", { addresses: ["192.0.2.1"], deployed: async () => false, apply: true }, fake.request);
  assert.deepEqual(fake.store.pools!.map((p) => p.name), ["stardust_a_b_b"]);
  assert.equal(fake.store.lbs!.length, 1);
});

test("releaseTraffic: a pool of the old name at another address is another account's cluster of the same name", async () => {
  const fake = cloudflareFake();
  fake.store.pools!.push({ id: "theirs", name: "stardust-b", enabled: true, origins: [{ name: "b", address: "198.51.100.7" }] });
  assert.deepEqual(await releaseTraffic(cf, "b", { addresses: ["192.0.2.2"], deployed: async () => true, apply: true }, fake.request), []);
  assert.deepEqual(fake.writes(), []);
});

test("releaseCloudflare: only with Cloudflare in front, and it needs its credentials", async () => {
  const fake = await behindCloudflare();
  const o = { apply: false, addresses: async () => lbs("192.0.2.2"), deployed: async () => true, request: fake.request };
  assert.deepEqual(await releaseCloudflare(main, { ...o, env: {} }), []);
  await assert.rejects(releaseCloudflare(standby, { ...o, env: {} }), /out of Cloudflare's load balancers[\s\S]*Nothing was changed/);
  const env = { STARDUST_CLOUDFLARE_TOKEN: "t", STARDUST_CLOUDFLARE_ACCOUNT: cf.account };
  const lines = await releaseCloudflare(standby, { ...o, env });
  assert.equal(lines[0], "Before the machines, in Cloudflare:");
  assert.match(lines.join("\n"), /only to 'a'/);
});

test("followAddress: the main cluster's pool follows its new address, and nothing is made without one", async () => {
  const fake = await behindCloudflare();
  assert.deepEqual(await followAddress(cf, ["a", "b"], { cluster: "a", address: "192.0.2.1" }, fake.request), []);
  const lines = await followAddress(cf, ["b", "a"], { cluster: "a", address: "192.0.2.50" }, fake.request);
  assert.match(lines.join(""), /to 192\.0\.2\.50 now \(it had 192\.0\.2\.1\)/);
  assert.equal((fake.store.pools![0]!.origins as { address: string }[])[0]!.address, "192.0.2.50");
  const empty = cloudflareFake();
  assert.deepEqual(await followAddress(cf, ["a", "b"], { cluster: "a", address: "192.0.2.1" }, empty.request), []);
  assert.deepEqual(empty.writes(), []);
});

// Keeps the type import used when the file is checked alone.
export type { Spec };

// --- A pair (pair.ts): the same steps, and no spec to change afterwards

test("failover of a pair: says no spec changes, and how the other cluster becomes the standby", async () => {
  const { asRole } = await import("../src/pair.js");
  const paired = asRole(parseSpec(base("b", "tor1", `platform: { storage: true, mysql: [{ name: ventas, size: 3 }] }\npair: { with: a.yaml, databases: [ventas] }\n${apps}`)), "standby");
  const b = cluster({ mysql: { "stardust.dev/cloned": "true" } });
  const said = await failover(paired, b.run, mainSide().main, { reachable: async () => false, startApps: async () => "Running: web, cola" });
  assert.match(said, /is the main one of the pair\. No spec needs a change\.[\s\S]*run plan and apply of 'a' once it answers: it becomes the standby/);
  assert.doesNotMatch(said, /take out the standby section/);
  // Stopped half way: the answer is to run failover again, not to edit the spec.
  const half = cluster({ mysql: { "stardust.dev/cloned": "true", "stardust.dev/promoted": "true" } });
  await assert.rejects(applyStandby(paired, config, half.run, mainSide().main, [], { now: () => now }), /a failover stopped half way[\s\S]*Run failover again/);
});
