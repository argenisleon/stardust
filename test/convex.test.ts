import assert from "node:assert/strict";
import { test } from "node:test";
import { appEnvs } from "../src/apps.js";
import { convexEnv, convexManifests, createConvex, databaseNameOf, generateAdminKey, originsOf, postgresUrl, resizeConvex, secretOf } from "../src/convex.js";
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
const noSleep = async () => {};

test("the spec lists Convex, ties it to a PostgreSQL, and points apps at it", () => {
  const s = spec(`platform: { storage: true, postgres: [{ name: db }], convex: [{ name: back, postgres: db }] }
apps: [{ name: web, image: ghcr.io/acme/shop, port: 80, convex: back }]`);
  assert.deepEqual(s.platform!.convex, [{ name: "back", postgres: "db", storage: 10, memory: "1Gi" }]);
  assert.equal(s.apps![0]!.convex, "back");
  // Needs storage and an existing PostgreSQL of the platform.
  assert.throws(() => spec("platform: { convex: [{ name: back, postgres: db }] }"), /need storage: true/);
  assert.throws(() => spec("platform: { storage: true, convex: [{ name: back, postgres: db }] }"), /not a PostgreSQL database of platform\.postgres/);
  // A name taken by another engine, and an app that points at a Convex that is not there.
  assert.throws(() => spec("platform: { storage: true, postgres: [{ name: db }], redis: [{ name: back }], convex: [{ name: back, postgres: db }] }"), /used twice/);
  assert.throws(() => spec(`platform: { storage: true, postgres: [{ name: db }] }
apps: [{ name: web, image: ghcr.io/acme/shop, port: 80, convex: back }]`), /not a Convex of platform\.convex/);
});

test("the two public domains come together, differ, and do not clash with an app's", () => {
  const ok = spec("platform: { storage: true, postgres: [{ name: db }], convex: [{ name: back, postgres: db, cloudDomain: api.example.com, siteDomain: hooks.example.com }] }");
  assert.equal(ok.platform!.convex[0]!.cloudDomain, "api.example.com");
  assert.throws(() => spec("platform: { storage: true, postgres: [{ name: db }], convex: [{ name: back, postgres: db, cloudDomain: api.example.com }] }"), /cloudDomain and siteDomain together/);
  assert.throws(() => spec("platform: { storage: true, postgres: [{ name: db }], convex: [{ name: back, postgres: db, cloudDomain: api.example.com, siteDomain: api.example.com }] }"), /must be different host names/);
  assert.throws(() => spec(`platform: { storage: true, postgres: [{ name: db }], convex: [{ name: back, postgres: db, cloudDomain: api.example.com, siteDomain: hooks.example.com }] }
apps: [{ name: web, image: ghcr.io/acme/shop, port: 80, domain: api.example.com }]`), /domain 'api.example.com' is already used/);
});

test("its origins are the public domains when given, the in-cluster service otherwise", () => {
  const base = { name: "back", postgres: "db", storage: 10, memory: "1Gi" };
  assert.deepEqual(originsOf(base), { cloud: "http://back.databases.svc.cluster.local:3210", site: "http://back.databases.svc.cluster.local:3211" });
  assert.deepEqual(originsOf({ ...base, cloudDomain: "api.example.com", siteDomain: "hooks.example.com" }), { cloud: "https://api.example.com", site: "https://hooks.example.com" });
});

test("the connection string is the server, without the database name or query params", () => {
  const secret = JSON.stringify({ data: b64({ username: "app", password: "p@ss word", host: "db-rw", port: "5432", dbname: "app", uri: "postgresql://app:x@db-rw:5432/app" }) });
  assert.equal(postgresUrl(secret), "postgresql://app:p%40ss%20word@db-rw.databases.svc.cluster.local:5432");
  assert.throws(() => postgresUrl(JSON.stringify({ data: {} })), /has no 'host'/);
});

test("the manifests: a single-node backend on a disk, the dashboard beside it, an ingress only when published", () => {
  const cluster = { name: "back", postgres: "db", storage: 20, memory: "2Gi" };
  const internal = convexManifests(cluster) as any[];
  assert.deepEqual(internal.map((o) => `${o.kind}/${o.metadata.name}`), ["Service/back", "StatefulSet/back", "Service/back-dashboard", "Deployment/back-dashboard"]);
  const set = internal.find((o) => o.kind === "StatefulSet");
  assert.equal(set.spec.replicas, 1, "Convex self-hosted is a single node");
  const container = set.spec.template.spec.containers[0];
  assert.match(container.image, /^ghcr\.io\/convex\/convex-backend:.*@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(container.ports.map((p: any) => p.containerPort), [3210, 3211]);
  assert.equal(set.spec.volumeClaimTemplates[0].spec.resources.requests.storage, "20Gi");
  const env = Object.fromEntries(container.env.map((e: any) => [e.name, e.value]));
  assert.equal(env.CONVEX_CLOUD_ORIGIN, "http://back.databases.svc.cluster.local:3210");
  assert.equal(env.DISABLE_BEACON, "true");
  assert.ok(container.envFrom.some((f: any) => f.secretRef.name === "back-convex-backend"), "its instance secret and database URL come from a secret, not the spec");

  const published = convexManifests({ ...cluster, cloudDomain: "api.example.com", siteDomain: "hooks.example.com" }) as any[];
  const ingress = published.find((o) => o.kind === "Ingress");
  assert.ok(ingress, "published Convex has an ingress");
  assert.deepEqual(ingress.spec.rules.map((r: any) => [r.host, r.http.paths[0].backend.service.port.number]), [["api.example.com", 3210], ["hooks.example.com", 3211]]);
  assert.equal(ingress.spec.tls[0].secretName, "back-convex-tls");
});

test("Convex's database name turns hyphens into underscores", () => {
  assert.equal(databaseNameOf("my-convex"), "my_convex");
  assert.equal(databaseNameOf("back"), "back");
});

test("the admin key is read from the backend, retrying until it answers", async () => {
  let tries = 0;
  const run = async (args: string[]) => {
    if (args.includes("./generate_admin_key.sh")) return ++tries < 2 ? "backend still starting" : "noise\nconvex-self-hosted|01c046ab1512d9306a6abda3eedec5dfe862f1fe0f66a5aee774fb9ae3fda87706facaf\n";
    return "";
  };
  assert.equal(await generateAdminKey("back", run, noSleep), "convex-self-hosted|01c046ab1512d9306a6abda3eedec5dfe862f1fe0f66a5aee774fb9ae3fda87706facaf");
});

test("it is created once: disks, an existing database, then the backend, its database and admin key", async () => {
  const created: string[] = [];
  const calls: string[] = [];
  let dbExists = "";
  const pgSecret = JSON.stringify({ data: b64({ username: "app", password: "pw", host: "db-rw", port: "5432" }) });
  const make = (has: { storage?: boolean; taken?: boolean }) => async (args: string[], stdin?: string) => {
    calls.push(args.join(" "));
    if (stdin && args[0] === "apply") for (const i of JSON.parse(stdin).items ?? [JSON.parse(stdin)]) created.push(`${i.kind}/${i.metadata.name}`);
    if (args[1] === "storageclass") return has.storage ? "storageclass/stardust" : "";
    if (args[1] === "statefulset/back") return has.taken ? "statefulset.apps/back" : "";
    if (args[1] === "secret" && args[2] === "db-app") return pgSecret;
    if (args[1] === "clusters.postgresql.cnpg.io") return "db-1";
    if (args.join(" ").includes("pg_database")) return dbExists;
    if (args.includes("./generate_admin_key.sh")) return "convex-self-hosted|0123456789abcdef0123456789abcdef0123456789abcdef";
    return "";
  };
  const c = { name: "back", postgres: "db", storage: 10, memory: "1Gi" };
  await assert.rejects(createConvex(c, make({})), /needs disks/);
  await assert.rejects(createConvex(c, make({ storage: true, taken: true })), /already something called 'back'/);

  await createConvex(c, make({ storage: true }), { instanceSecret: () => "sekret", sleep: noSleep });
  assert.ok(calls.some((l) => l.includes("create database back owner app")), "it creates the database Convex owns");
  assert.deepEqual(created, ["Namespace/databases", "Secret/back-convex-backend", "Service/back", "StatefulSet/back", "Service/back-dashboard", "Deployment/back-dashboard", "Secret/back-convex"]);
  assert.ok(calls.some((l) => l.startsWith("rollout status statefulset/back")));
  assert.ok(calls.some((l) => l.startsWith("rollout status deployment/back-dashboard")));
});

test("the database is not created again when it is already there", async () => {
  const calls: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args.join(" "));
    if (args[1] === "storageclass") return "storageclass/stardust";
    if (args[1] === "secret" && args[2] === "db-app") return JSON.stringify({ data: b64({ username: "app", password: "pw", host: "db-rw", port: "5432" }) });
    if (args[1] === "clusters.postgresql.cnpg.io") return "db-1";
    if (args.join(" ").includes("pg_database")) return "1"; // already there
    if (args.includes("./generate_admin_key.sh")) return "convex-self-hosted|0123456789abcdef0123456789abcdef0123456789abcdef";
    return "";
  };
  await createConvex({ name: "back", postgres: "db", storage: 10, memory: "1Gi" }, run, { sleep: noSleep });
  assert.ok(!calls.some((l) => l.includes("create database")), "an existing database is left alone");
});

test("an app gets CONVEX_URL and the admin key, and is restarted when they change", async () => {
  const secret = (version: string) => JSON.stringify({ metadata: { resourceVersion: version }, data: b64({ url: "https://api.example.com", siteUrl: "https://hooks.example.com", adminKey: "convex-self-hosted|abc" }) });
  assert.deepEqual(convexEnv(secret("1")), {
    CONVEX_URL: "https://api.example.com",
    CONVEX_SELF_HOSTED_URL: "https://api.example.com",
    CONVEX_SELF_HOSTED_ADMIN_KEY: "convex-self-hosted|abc",
    CONVEX_SITE_URL: "https://hooks.example.com",
  });
  assert.throws(() => convexEnv(JSON.stringify({ data: {} })), /has no 'url'/);

  const s = spec(`platform: { storage: true, postgres: [{ name: db }], convex: [{ name: back, postgres: db }] }
apps: [{ name: web, image: ghcr.io/acme/shop, port: 80, convex: back }, { name: other, image: ghcr.io/acme/shop, port: 80 }]`);
  let version = "3";
  const run = async (args: string[]) => (args[1] === "secret" && args[2] === secretOf("back") ? secret(version) : "");
  const envs = await appEnvs(s.apps!, run);
  assert.deepEqual([...envs.keys()], ["web"]);
  assert.equal(envs.get("web")!.vars.CONVEX_SELF_HOSTED_ADMIN_KEY, "convex-self-hosted|abc");
  assert.equal(envs.get("web")!.digest, "-back.c3");
  version = "4";
  assert.equal((await appEnvs(s.apps!, run)).get("web")!.digest, "-back.c4");
  await assert.rejects(appEnvs(s.apps!, async () => ""), /uses Convex 'back', which this cluster does not have\. Add it to platform\.convex/);
});

test("resize updates memory and published origins, keeping the instance and admin key", async () => {
  const calls: { line: string; stdin?: string }[] = [];
  const run = async (args: string[], stdin?: string) => {
    calls.push({ line: args.join(" "), stdin });
    if (args.join(" ").includes('env[?(@.name=="CONVEX_CLOUD_ORIGIN")]')) return "http://back.databases.svc.cluster.local:3210";
    if (args.join(" ").includes('env[?(@.name=="CONVEX_SITE_ORIGIN")]')) return "http://back.databases.svc.cluster.local:3211";
    if (args.join(" ").includes("resources.limits.memory")) return "1Gi";
    if (args[1] === "secret") return JSON.stringify({ data: b64({ adminKey: "convex-self-hosted|abc" }) });
    return "";
  };
  assert.equal(await resizeConvex({ name: "back", postgres: "db", storage: 10, memory: "1Gi" }, run), "Convex 'back': already there.");
  const grew = await resizeConvex({ name: "back", postgres: "db", storage: 10, memory: "2Gi" }, run);
  assert.match(grew, /2Gi of memory/);
  assert.ok(calls.some((c) => c.line === "set resources statefulset/back -n databases -c convex --requests=memory=2Gi --limits=memory=2Gi"));
});
