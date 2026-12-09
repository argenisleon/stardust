import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { TOOL_ACCESS } from "../src/access.ts";
import { toMermaid } from "../src/diagram.ts";
import { appCalls, outsideHosts } from "../src/infra-map/env.ts";
import { parseExternal } from "../src/infra-map/command.ts";
import { infraMap, toMapMermaid, type InfraMap } from "../src/infra-map/index.ts";
import type { LiveIO } from "../src/infra-map/live.ts";
import { parseSpec, type App } from "../src/spec.ts";

/**
 * The map of a deployment (src/infra-map): snapshots of its Mermaid and JSON
 * for the shapes a deployment takes, and checks that the Mermaid is valid.
 * UPDATE_SNAPSHOTS=1 bun test test/infra-map.test.ts writes them again.
 */

const ROOT = path.resolve("/specs");
const at = (f: string) => path.join(ROOT, f);

/** A folder of specs in memory. */
const files = (all: Record<string, string>) => async (file: string): Promise<string> => {
  const name = path.relative(ROOT, file).split(path.sep).join("/");
  const text = all[name];
  if (text === undefined) throw Object.assign(new Error(`ENOENT: ${name}`), { code: "ENOENT" });
  return text;
};

const cluster = (name: string, provider: string, region: string, extra = "") => `name: ${name}
provider: ${provider}
region: ${region}
adminCidrs: ["203.0.113.7/32"]
controlPlane: { size: small, count: 1 }
pools:
  - name: web
    size: medium
    count: 2
    autoscale: { min: 2, max: 4 }
    loadBalancer: { ports: [{ listen: 80, target: 30080 }, { listen: 443, target: 30443 }] }
${extra}`;

const SHOP_APPS = `apps:
  - name: shop
    image: ghcr.io/acme/shop:v1.2.0
    port: 8080
    domains: [shop.example.com, www.shop.example.com]
    autoscale: { min: 2, max: 6 }
    database: orders
    redis: sessions
    env:
      PAYMENTS_URL: http://payments:3000/api
      SEARCH_HOST: search.stardust-apps.svc.cluster.local
      ANALYTICS_DB_HOST: warehouse.example.net
      CACHE_URL: rediss://user:secret@cache.example.org:6380/0
      PUBLIC_URL: https://shop.example.com
  - name: payments
    image: ghcr.io/acme/payments@sha256:${"a".repeat(64)}
    port: 3000
    replicas: 1
  - name: search
    image: ghcr.io/acme/search
    port: 9200
  - name: worker
    image: ghcr.io/acme/shop:v1.2.0
    command: [bin/worker]
    replicas: 1
    database: orders
    env: { QUEUE: "default" }
`;

const PLATFORM = `platform:
  storage: true
  postgres: [{ name: orders, size: 20, instances: 2 }]
  mysql: [{ name: legacy, size: 10, backups: hourly }]
  redis: [{ name: sessions, memory: 512Mi, size: 2 }]
`;

const SPECS = {
  single: { "shop.yaml": cluster("shop", "digitalocean", "fra1", `${PLATFORM}${SHOP_APPS}`) },
  pair: {
    "east.yaml": cluster("east", "digitalocean", "nyc3", `cache: cache.yaml
platform:
  storage: true
  postgres: [{ name: orders, size: 20, instances: 2 }]
  telemetry: { witness: watch.yaml }
pair: { with: west.yaml, databases: [orders], traffic: { witness: [watch.yaml] } }
monitor: { witness: watch.yaml }
apps:
  - name: shop
    image: ghcr.io/acme/shop:main
    port: 8080
    domain: shop.apps.example.com
    database: orders
  - name: mailer
    image: ghcr.io/acme/mailer:main
`),
    "west.yaml": cluster("west", "vultr", "ewr", `platform:
  storage: true
  postgres: [{ name: orders, size: 40, instances: 2 }]
  telemetry: { witness: watch.yaml, logs: false }
pair: { with: east.yaml, databases: [orders], traffic: { witness: [watch.yaml] } }
monitor: { witness: watch.yaml }
apps:
  - name: shop
    image: ghcr.io/acme/shop:main
    port: 8080
    domain: shop.apps.example.com
    database: orders
  - name: mailer
    image: ghcr.io/acme/mailer:main
`),
    "watch.yaml": `witness:
  name: watch
  provider: gcp
  region: us-central1
  dns: { zone: apps.example.com, nameserver: ns.example.com }
  telemetry: { disk: 20 }
`,
    "cache.yaml": `cache:
  name: images
  provider: digitalocean
  regions: [nyc3]
  registry: { disk: 30 }
`,
  },
  standby: {
    "main.yaml": cluster("main", "digitalocean", "nyc3", `platform:
  storage: true
  postgres: [{ name: orders, size: 20, instances: 2 }]
  mysql: [{ name: legacy, size: 10 }]
monitor: cloudflare
apps:
  - name: shop
    image: ghcr.io/acme/shop:main
    port: 8080
    domain: shop.example.com
    database: orders
  - name: worker
    image: ghcr.io/acme/shop:main
    database: legacy
`),
    "standby.yaml": cluster("standby", "vultr", "ewr", `platform: { storage: true }
standby: { of: main.yaml, databases: [orders, legacy], traffic: cloudflare }
apps:
  - name: shop
    image: ghcr.io/acme/shop:main
    port: 8080
    domain: shop.example.com
    database: orders
  - name: worker
    image: ghcr.io/acme/shop:main
    database: legacy
`),
    "cold.yaml": cluster("cold", "gcp", "us-east4", `platform: { storage: true }
standby: { of: main.yaml, databases: [orders], cold: true, traffic: { witness: [gone.yaml] } }
apps:
  - name: shop
    image: ghcr.io/acme/shop:main
    port: 8080
    domain: shop.example.com
    database: orders
`),
  },
};

/** The map with the paths of the files as their names, the same on every computer. */
const portable = (map: InfraMap) => JSON.parse(JSON.stringify(map, (k, v) => (k === "file" && typeof v === "string" ? path.basename(v) : v))) as InfraMap;

const SNAPSHOTS = "test/fixtures/infra-map";

function snapshot(name: string, map: InfraMap): void {
  const mermaid = toMapMermaid(map);
  const json = `${JSON.stringify(portable(map), null, 2)}\n`.replace(/[A-Za-z]:\\\\specs\\\\|\/specs\//g, "");
  const files: [string, string][] = [[`${name}.mmd`, `${mermaid}\n`], [`${name}.json`, json]];
  for (const [file, content] of files) {
    const full = path.join(SNAPSHOTS, file);
    if (process.env.UPDATE_SNAPSHOTS || !existsSync(full)) {
      mkdirSync(SNAPSHOTS, { recursive: true });
      writeFileSync(full, content);
      continue;
    }
    assert.equal(content, readFileSync(full, "utf8").replace(/\r\n/g, "\n"), `${file} changed: look at the diff, and run with UPDATE_SNAPSHOTS=1 if it is right`);
  }
}

/** What would break Mermaid: subgraphs left open, an id given twice, an edge to nothing, a raw quote in a label. */
function assertValidMermaid(code: string): void {
  const lines = code.split("\n");
  assert.equal(lines[0], "flowchart TB");
  let depth = 0;
  const ids = new Set<string>();
  for (const line of lines.slice(1).map((l) => l.trim())) {
    const group = /^subgraph (\w+)\["(.*)"\]$/.exec(line);
    const node = /^(\w+)(\[\[|\[\(|\(\[|\{\{|\[)"(.*)"(\]\]|\)\]|\]\)|\}\}|\])(:::\w+)?$/.exec(line);
    if (group || node) {
      const [id, text] = group ? [group[1]!, group[2]!] : [node![1]!, node![3]!];
      assert.ok(!ids.has(id), `id ${id} is used twice`);
      assert.ok(!/^(end|graph|subgraph|flowchart|style|class|classDef|click|default)$/.test(id), `${id} is a Mermaid keyword`);
      assert.ok(!/["`]/.test(text), `raw quote in ${line}`);
      ids.add(id);
      if (group) depth++;
      continue;
    }
    if (line === "end") {
      depth--;
      assert.ok(depth >= 0, "an end without its subgraph");
      continue;
    }
    const edge = /^(\w+) (-->|-\.->|<-\.->|<-->)(?:\|"([^"]*)"\|)? (\w+)$/.exec(line);
    if (edge) {
      assert.ok(ids.has(edge[1]!) && ids.has(edge[4]!), `edge to a node not declared: ${line}`);
      continue;
    }
    assert.match(line, /^classDef \w+ [\w:#,.\- ]+$/, `a line Mermaid would not read: ${line}`);
  }
  assert.equal(depth, 0, "a subgraph is not closed");
}

const map = (specs: Record<string, string>, given: string[], opts: Parameters<typeof infraMap>[1] = {}) => infraMap(given.map(at), { read: files(specs), ...opts });

test("a single cluster: its machines, load balancer, apps, databases, Redis and what they use", async () => {
  const m = await map(SPECS.single, ["shop.yaml"], { external: [{ name: "Stripe \"live\"", note: "payments API", apps: ["payments"] }] });
  assertValidMermaid(toMapMermaid(m));
  snapshot("single", m);
  const edges = m.edges.map((e) => `${e.from} ${e.kind} ${e.to}${e.label ? ` (${e.label})` : ""}`);
  assert.ok(edges.includes("n_cluster_shop_app_shop uses n_cluster_shop_data_orders (database)"));
  assert.ok(edges.includes("n_cluster_shop_app_shop uses n_cluster_shop_data_sessions (redis)"));
  assert.ok(edges.includes("n_cluster_shop_app_shop calls n_cluster_shop_app_payments (PAYMENTS_URL)"));
  assert.ok(edges.includes("n_cluster_shop_app_shop calls n_cluster_shop_app_search (SEARCH_HOST)"));
  assert.ok(edges.includes("n_visitors visit n_cluster_shop_lb_web (shop.example.com +1)"));
  // Outside stardust: from plain env, never who nor the password; and the one named in the call, its quote escaped.
  const hosts = m.nodes.filter((n) => n.kind === "external").map((n) => n.lines.join(" | "));
  assert.deepEqual(hosts, ["Database | warehouse.example.net", "Redis | cache.example.org", "Stripe \"live\" | payments API"]);
  assert.ok(!JSON.stringify(m).includes("secret"));
  assert.ok(toMapMermaid(m).includes("Stripe #quot;live#quot;"));
});

test("a pair across two clouds sharing a witness (metrics, logs, DNS) and a cache", async () => {
  const m = await map(SPECS.pair, ["east.yaml"], { detail: "overview" });
  assertValidMermaid(toMapMermaid(m));
  snapshot("pair-overview", m);
  // Both clusters, the witness and the cache, read from one spec.
  assert.deepEqual(m.nodes.filter((n) => n.kind === "cluster").map((n) => n.attributes.role), ["pair", "pair"]);
  assert.ok(!m.nodes.some((n) => n.kind === "app"), "overview leaves the apps out");
  const kinds = m.edges.map((e) => `${e.kind}${e.label ? `:${e.label}` : ""}`);
  for (const k of ["replication:pair · copies orders", "telemetry:metrics · logs", "telemetry:metrics", "monitor:replica reports", "image:Talos image · app images", "dns:answers DNS", "visit:shop.apps.example.com"]) assert.ok(kinds.includes(k), `${k} in ${kinds.join(", ")}`);
  // The pair is drawn once, both ways, dashed.
  assert.equal(m.edges.filter((e) => e.kind === "replication").length, 1);
  assert.ok(m.edges.find((e) => e.kind === "replication")!.both);
  const full = await map(SPECS.pair, ["east.yaml", "west.yaml"]);
  assertValidMermaid(toMapMermaid(full));
  snapshot("pair-full", full);
  assert.deepEqual(full.nodes.filter((n) => n.kind === "app" && n.attributes.name === "mailer").map((n) => n.attributes.stopped), ["when standby", "when standby"]);
});

test("a warm standby and a cold one of the same main cluster, and a witness spec that is missing", async () => {
  const m = await map(SPECS.standby, ["standby.yaml", "cold.yaml"]);
  assertValidMermaid(toMapMermaid(m));
  snapshot("standby", m);
  const role = (name: string) => m.nodes.find((n) => n.kind === "cluster" && n.attributes.name === name)!.lines[0];
  assert.equal(role("main"), "main · nyc3 · main of standby, cold");
  assert.equal(role("standby"), "standby · ewr · standby of main");
  assert.equal(role("cold"), "cold · us-east4 · cold standby of main");
  const replication = m.edges.filter((e) => e.kind === "replication").map((e) => e.label);
  assert.deepEqual(replication, ["copies orders, legacy", "backups of orders, restored on activation"]);
  // The copies of a standby are drawn with the engine and size of the main cluster's.
  assert.deepEqual(m.nodes.find((n) => n.id === "n_cluster_standby_data_legacy")!.lines, ["MySQL legacy", "10 GiB", "copy, in sync"]);
  assert.equal(m.nodes.find((n) => n.id === "n_cluster_standby_app_worker")!.attributes.stopped, true);
  assert.ok(m.nodes.some((n) => n.kind === "missing" && n.lines[0] === "gone.yaml"));
  assert.match(m.warnings.join("\n"), /gone\.yaml could not be read: file not found/);
  assert.ok(m.nodes.find((n) => n.id === "n_cluster_cold_machines")!.lines.includes("not created until activated"));
});

test("live: the role read from the clusters draws the pair from its main cluster, with what is ready", async () => {
  const view = (ready: number) => ({
    nodes: [1, 2, 3].map((i) => ({ metadata: { name: `n${i}` }, status: { conditions: [{ type: "Ready", status: i <= ready ? "True" : "False" }] } })),
    pods: [], databases: [], postgres: [],
    apps: [{ metadata: { name: "shop" }, spec: { replicas: 2 }, status: { readyReplicas: 1 } }],
  });
  const io: LiveIO = {
    view: async (spec) => {
      if (spec.name === "west") throw new Error("Unable to connect to the server: dial tcp 192.0.2.1:6443: i/o timeout\nmore");
      return view(2);
    },
    role: async (spec) => (spec.name === "east" ? "main" : "standby"),
  };
  const m = await map(SPECS.pair, ["east.yaml"], { live: true, liveIO: io });
  assertValidMermaid(toMapMermaid(m));
  const replication = m.edges.filter((e) => e.kind === "replication");
  assert.deepEqual(replication.map((e) => [e.from, e.to, e.both]), [["n_cluster_east_machines", "n_cluster_west_machines", undefined]]);
  assert.equal(m.nodes.find((n) => n.kind === "cluster" && n.attributes.name === "east")!.lines[0], "east · nyc3 · main · pair with west");
  assert.ok(m.nodes.find((n) => n.id === "n_cluster_east_machines")!.lines.includes("2/3 nodes Ready"));
  assert.ok(m.nodes.find((n) => n.id === "n_cluster_east_app_shop")!.lines.includes("ready 1/2"));
  assert.ok(m.nodes.find((n) => n.id === "n_cluster_west_machines")!.lines.includes("does not answer"));
  assert.match(m.warnings.join("\n"), /'west' does not answer: Unable to connect to the server: dial tcp 192\.0\.2\.1:6443: i\/o timeout$/m);
});

test("the plain env of an app: other apps of the cluster and databases outside it, never a password", () => {
  const app = (env: Record<string, string>): App => parseSpec(cluster("c", "hetzner", "fsn1", `apps: [{ name: a, image: ghcr.io/x/a, port: 80, env: ${JSON.stringify(env)} }]`)).apps![0]!;
  const names = new Set(["a", "b", "orders"]);
  assert.deepEqual(appCalls(app({ B_URL: "http://b", O: "orders:3000", SELF: "http://a", X: "http://elsewhere.example.com", ORDERS_SERVICE: "orders.stardust-apps" }), names), [
    { app: "b", via: "B_URL" }, { app: "orders", via: "O" },
  ]);
  assert.deepEqual(appCalls(app({ NOTE: "b" }), names), [], "a bare name only under a key that says it is a host");
  assert.deepEqual(outsideHosts(app({
    DB_HOST: "db.example.com", DATABASE_URL: "postgres://u:p@pg.example.com:5432/app", MONGO_URI: "mongodb+srv://x:y@m.example.net/db",
    API_URL: "https://api.example.com", REDIS_HOST: "localhost", LOCAL: "mysql://127.0.0.1:3306/x", IN: "redis://cache.databases.svc.cluster.local:6379",
  })), [
    { host: "db.example.com", via: "DB_HOST", what: "Database" }, { host: "pg.example.com", via: "DATABASE_URL", what: "PostgreSQL" }, { host: "m.example.net", via: "MONGO_URI", what: "MongoDB" },
  ]);
});

test("--external takes a name and the apps that use it", () => {
  assert.deepEqual(parseExternal("AWS RDS=web, worker"), { name: "AWS RDS", apps: ["web", "worker"] });
  assert.deepEqual(parseExternal("Mailgun"), { name: "Mailgun" });
  assert.throws(() => parseExternal("=web"), /needs a name/);
});

test("infra_map is offered only on the user's computer, and diagram keeps its classes for plan and rollout", () => {
  assert.equal(TOOL_ACCESS.infra_map, "local");
  const out = toMermaid(parseSpec(cluster("c", "hetzner", "fsn1")), { added: ["web_2"], resized: ["web_1"] });
  assert.ok(out.includes("web_2[") && out.includes(":::added") && out.includes(":::resized"));
  assert.ok(out.endsWith([
    "  classDef cp fill:#dbeafe,stroke:#1d4ed8,color:#0f172a",
    "  classDef worker fill:#dcfce7,stroke:#15803d,color:#0f172a",
    "  classDef lb fill:#fef3c7,stroke:#b45309,color:#0f172a",
    "  classDef added fill:#bbf7d0,stroke:#15803d,stroke-width:3px,stroke-dasharray:6 3,color:#0f172a",
    "  classDef resized fill:#fde68a,stroke:#b45309,stroke-width:3px,color:#0f172a",
  ].join("\n")));
});
