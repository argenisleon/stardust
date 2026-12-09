import assert from "node:assert/strict";
import { test } from "node:test";
import { liveGap, readLogsAnywhere, witnessQuery, windowOf, type LogsDeps } from "../src/logs.js";
import { parseSpec } from "../src/spec.js";
import { parseWitness } from "../src/witness/spec.js";

const spec = parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ['203.0.113.7/32']
controlPlane: {}
pools: [{ name: web, size: small, count: 2 }]
apps:
  - { name: web, image: ghcr.io/acme/web:latest, port: 8080 }
platform:
  storage: true
  mysql: [{ name: appdb, size: 10 }]
  redis: [{ name: cache }]
  telemetry: { witness: w.yaml }
`);

const w = parseWitness("witness:\n  name: vigia\n  provider: vultr\n  region: ewr\n  adminCidrs: ['203.0.113.7/32']\n  telemetry: {}\n");
const NOW = Date.parse("2026-12-09T12:00:00Z");

const pod = (name: string, startTime: string) => ({ metadata: { name }, spec: { containers: [{ name: "app" }] }, status: { phase: "Running", startTime, containerStatuses: [] } });

/** A cluster whose pods of web started at these times, or one that does not answer. */
function cluster(starts: string[] | "down"): LogsDeps["run"] {
  return async (args) => {
    if (starts === "down") throw new Error("kubectl get failed: dial tcp 203.0.113.9:6443: i/o timeout");
    if (args[1] === "pods") return JSON.stringify({ items: starts.map((s, i) => pod(`web-${i}`, s)) });
    if (args[0] === "logs") return "2026-12-09T11:59:00.000000000Z GET / 200\n";
    return "";
  };
}

function deps(run: LogsDeps["run"], queries: string[] = []): LogsDeps {
  return {
    run, now: () => NOW,
    witness: async () => ({ w, find: async () => ({ url: "https://203.0.113.5", ca: "" }), password: () => "p".repeat(16) }),
    query: async (_w, _p, q, o) => {
      queries.push(`${q} | ${o.since} | ${o.limit}`);
      return "2026-12-09T10:00:00Z shop stardust-apps/web-0 [app] older line";
    },
  };
}

test("the query on the witness names the cluster and the pods: an app by its label, a database by its pods, with the filters", () => {
  assert.equal(witnessQuery(spec, { app: "web" }), 'cluster:="shop" app:="web"');
  assert.equal(witnessQuery(spec, { app: "cache" }), 'cluster:="shop" namespace:="databases" pod:~"^cache-[0-9]+$"');
  assert.equal(witnessQuery(spec, { app: "deployer" }), 'cluster:="shop" namespace:="stardust-apps" pod:~"^stardust-deployer-"');
  assert.match(witnessQuery(spec, { app: "web", errors: true, grep: "a.b (c)" }), /_msg:~"\(\?i\)\(error\|.*_msg:~"\(\?i\)a\\\\.b \\\\\(c\\\\\)"/);
  assert.throws(() => witnessQuery(spec, { app: "nope" }), /web, appdb, cache, deployer/);
});

test("a window is s, m, h or d; pods younger than it leave a gap only the witness fills", () => {
  assert.equal(windowOf("2h"), 7_200_000);
  assert.equal(windowOf(undefined), undefined);
  assert.throws(() => windowOf("yesterday"), /since must be/);
  const pods = [pod("web-0", "2026-12-08T00:00:00Z"), pod("web-1", "2026-12-09T11:50:00Z")];
  assert.equal(liveGap(pods, undefined, NOW), undefined);
  assert.equal(liveGap(pods, 5 * 60_000, NOW), undefined);
  assert.match(liveGap(pods, 30 * 60_000, NOW)!, /pod web-1 started 10 min ago/);
});

test("logs reads live when the cluster answers and its pods hold the window, and says the witness has more", async () => {
  const out = await readLogsAnywhere(spec, { app: "web", since: "15m" }, deps(cluster(["2026-12-01T00:00:00Z"])));
  assert.match(out, /GET \/ 200/);
  assert.match(out, /Source: live from the pods\. The witness keeps these logs/);
});

test("logs reads the witness when the cluster does not answer, no pod runs, a pod is newer than the window, or the window is over 1 h", async () => {
  const cases: [string, LogsDeps["run"], string | undefined, RegExp][] = [
    ["down", cluster("down"), undefined, /because the cluster does not answer \(.*i\/o timeout/],
    ["no pods", cluster([]), undefined, /because app 'web' has no pod running/],
    ["young pod", cluster(["2026-12-09T11:50:00Z"]), "30m", /because pod web-0 started 10 min ago/],
    ["long window", cluster(["2026-12-01T00:00:00Z"]), "6h", /because the window \(6h\) is longer than 1 hour/],
  ];
  for (const [name, run, since, why] of cases) {
    const queries: string[] = [];
    const out = await readLogsAnywhere(spec, { app: "web", ...(since ? { since } : {}) }, deps(run, queries));
    assert.match(out, /^Source: witness 'vigia'/, name);
    assert.match(out, why, name);
    assert.match(out, /older line/, name);
    assert.equal(queries.length, 1, name);
  }
  const queries: string[] = [];
  await readLogsAnywhere(spec, { app: "web", since: "2d", lines: 50 }, deps(cluster([]), queries));
  assert.deepEqual(queries, ['cluster:="shop" app:="web" | 2d | 50']);
});

test("source forces one; without a witness a cluster that does not answer is said, not hidden", async () => {
  const live = await readLogsAnywhere(spec, { app: "web", since: "6h", source: "live" }, deps(cluster(["2026-12-09T11:50:00Z"])));
  assert.match(live, /Source: live from the pods/);
  const witness = await readLogsAnywhere(spec, { app: "web", source: "witness" }, deps(cluster(["2026-12-01T00:00:00Z"])));
  assert.match(witness, /because it was asked for/);
  const { witness: _none, ...noWitness } = deps(cluster("down"));
  const down = await readLogsAnywhere(spec, { app: "web" }, noWitness);
  assert.match(down, /Could not read the logs live: the cluster does not answer/);
  assert.match(down, /No witness keeps this cluster's logs/);
  await assert.rejects(readLogsAnywhere(spec, { app: "web", source: "witness" }, noWitness), /No witness keeps the logs of 'shop'/);
});

test("previous stays live: only the pods keep the container before its restart", async () => {
  const out = await readLogsAnywhere(spec, { app: "web", since: "6h", previous: true }, deps(cluster(["2026-12-01T00:00:00Z"])));
  assert.match(out, /Source: live/);
});
