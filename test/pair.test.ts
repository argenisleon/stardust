import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { asRole, decide, describeRole, planRole, readPeer, resolvePair, type PairIO, type Side } from "../src/pair.js";
import { TOOK_OVER, TOOK_OVER_AT } from "../src/rejoin.js";
import { parseSpec, type Spec } from "../src/spec.js";

const text = (name: string, other: string, extra = "") => `name: ${name}
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, loadBalancer: { ports: [{ listen: 443, target: 30443 }] } }]
providers: { digitalocean: { sshKeys: ["1"] } }
platform: { storage: true, postgres: [{ name: tienda, size: 5 }], mysql: [{ name: ventas, size: 3 }], redis: [{ name: colas }] }
pair: { with: ${other}.yaml, databases: [tienda, ventas], traffic: { witness: [testigo.yaml] } }
apps:
  - { name: web, image: ghcr.io/acme/shop:main, port: 8080, domain: shop.example.com, database: tienda }
  - { name: cola, image: ghcr.io/acme/shop:main, command: [php, artisan, queue:work], database: tienda }
${extra}`;
const a = parseSpec(text("a", "b"));

const side = (name: string, states: string, opts: { deployed?: boolean; answers?: boolean; marks?: (Side["dbs"][number]["mark"] | undefined)[] } = {}): Side => ({
  name, deployed: opts.deployed ?? true, answers: opts.answers ?? true,
  dbs: [...states].map((s, i) => ({ state: s === "w" ? "writable" as const : s === "r" ? "replica" as const : "missing" as const, ...(opts.marks?.[i] ? { mark: opts.marks[i]! } : {}) })),
});
const none = (name: string) => side(name, "--", { deployed: false, answers: false });
const from = (cluster: string, at: string) => ({ from: cluster, at });

test("spec: a pair lists databases of its own platform, and excludes standby", () => {
  assert.equal(a.pair?.with, "b.yaml");
  assert.throws(() => parseSpec(text("a", "b").replace("databases: [tienda, ventas]", "databases: [tienda, colas]")), /'colas' is not a PostgreSQL or MySQL database of platform/);
  assert.throws(() => parseSpec(text("a", "b").replace("databases: [tienda, ventas]", "databases: [tienda, tienda]")), /listed twice/);
  assert.throws(() => parseSpec(text("a", "b", "standby: { of: b.yaml, databases: [otra] }")), /pair or standby, not both/);
});

test("decide: the first cluster of a pair is the main one, and the second stands by", () => {
  assert.equal(decide(none("a"), none("b")).role, "main");
  assert.equal(decide(side("a", "--"), none("b")).role, "main");
  assert.equal(decide(side("a", "ww"), none("b")).role, "main");
  assert.deepEqual(decide(side("b", "--"), side("a", "ww")), { role: "standby", why: "'a' holds the databases" });
  assert.equal(decide(side("b", "rr"), side("a", "ww")).role, "standby");
  // A copy still missing does not change it.
  assert.equal(decide(side("b", "r-"), side("a", "ww")).role, "standby");
});

test("decide: after a failover the roles swap with no change in the specs", () => {
  const took = [from("a", "2026-12-07T10:00:00Z"), from("a", "2026-12-07T10:00:00Z")];
  // b took over; a, as it was, still accepts writes.
  const b = decide(side("b", "ww", { marks: took }), side("a", "ww"));
  assert.equal(b.role, "main");
  assert.equal(b.tookOver, true);
  assert.deepEqual(decide(side("a", "ww"), side("b", "ww", { marks: took })), { role: "standby", replaces: true, why: "'b' took over from it in a failover" });
  // Once a follows b, a failover to b has nothing left to finish.
  assert.equal(decide(side("b", "ww", { marks: took }), side("a", "rr")).tookOver, false);
  // And back: a took over from b later, so b's older mark does not make a the standby.
  const back = [from("b", "2026-12-08T10:00:00Z"), from("b", "2026-12-08T10:00:00Z")];
  assert.equal(decide(side("a", "ww", { marks: back }), side("b", "ww", { marks: took })).role, "main");
  assert.equal(decide(side("b", "ww", { marks: took }), side("a", "ww", { marks: back })).replaces, true);
});

test("decide: a failover that promoted only some databases is still a standby, to be finished", () => {
  const d = decide(side("b", "wr", { marks: [from("a", "2026-12-07T10:00:00Z")] }), side("a", "ww"));
  assert.equal(d.role, "standby");
  assert.match(d.why, /run failover again/);
});

test("decide: refuses when it cannot tell, and never creates empty databases beside ones it cannot see", () => {
  assert.throws(() => decide(side("a", "ww"), side("b", "ww")), /both hold databases[\s\S]*neither took over/);
  assert.throws(() => decide(side("a", "--", { answers: false }), side("b", "ww")), /'a' does not answer/);
  assert.throws(() => decide(side("b", "--"), side("a", "--", { answers: false })), /creating them empty here could leave two main clusters/);
  assert.throws(() => decide(side("a", "--"), side("b", "rr")), /run failover with the spec of 'b' first/);
  // The main one goes on when the other does not answer, and says what it could not check.
  const alone = decide(side("b", "ww", { marks: [from("a", "2026-12-07T10:00:00Z")] }), side("a", "--", { answers: false }));
  assert.equal(alone.role, "main");
  assert.equal(alone.tookOver, true);
  assert.match(alone.warning ?? "", /'a' does not answer/);
});

test("asRole: a standby follows the databases of the pair instead of creating them, and keeps the rest of its platform", () => {
  assert.equal(asRole(a, "main"), a);
  const s = asRole(a, "standby");
  assert.deepEqual(s.standby, { of: "b.yaml", databases: ["tienda", "ventas"], traffic: { witness: ["testigo.yaml"] } });
  assert.deepEqual([s.platform?.postgres, s.platform?.mysql], [[], []]);
  assert.deepEqual(s.platform?.redis.map((r) => r.name), ["colas"]);
  assert.ok(s.pair, "it keeps its pair section, which tells it from a spec with a standby section");
});

/** Both specs in a folder, and the clusters as kubectl sees them. */
async function folder(bText = text("b", "a")) {
  const dir = await mkdtemp(path.join(tmpdir(), "stardust-pair-"));
  await writeFile(path.join(dir, "a.yaml"), text("a", "b"));
  await writeFile(path.join(dir, "b.yaml"), bText);
  return dir;
}

type Fake = { pg?: { replica?: boolean; notes?: Record<string, string> }; mysql?: Record<string, string>; down?: boolean };
const io = (clusters: Record<string, Fake | undefined>): PairIO => ({
  deployed: async () => ({}),
  cluster: async (spec: Spec) => {
    const c = clusters[spec.name];
    if (!c) return undefined;
    return async (args: string[]) => {
      const line = args.join(" ");
      if (c.down) throw new Error("connection refused");
      if (line.startsWith("get crd")) return c.pg ? "customresourcedefinition/clusters.postgresql.cnpg.io\n" : "";
      if (line.startsWith("get clusters.postgresql.cnpg.io tienda")) return c.pg ? JSON.stringify({ spec: { replica: { enabled: !!c.pg.replica } }, metadata: { annotations: c.pg.notes ?? {} } }) : "";
      if (line.startsWith("get statefulset ventas")) return c.mysql ? JSON.stringify({ metadata: { annotations: c.mysql } }) : "";
      return "";
    };
  },
});

test("readPeer: both specs must describe the same pair", async () => {
  assert.equal((await readPeer(a, await folder())).name, "b");
  await assert.rejects(readPeer(a, await folder(text("b", "a").replace(/pair: .*\n/, ""))), /has no pair section: both clusters carry it/);
  await assert.rejects(readPeer(a, await folder(text("b", "a").replace("databases: [tienda, ventas]", "databases: [tienda]"))), /'ventas' is in the pair of 'a' and not in the pair of 'b'/);
  await assert.rejects(readPeer(a, await folder(text("a", "b"))), /not of this one/);
});

test("resolvePair: reads the role from both clusters, PostgreSQL and MySQL", async () => {
  const dir = await folder();
  const b = parseSpec(text("b", "a"));
  const mark = { [TOOK_OVER]: "a", [TOOK_OVER_AT]: "2026-12-07T10:00:00.000Z" };

  // a deployed, b new: b stands by and its plan says what apply does.
  const first = await resolvePair(b, dir, io({ a: { pg: {}, mysql: {} }, b: {} }));
  assert.equal(first.decision?.role, "standby");
  assert.deepEqual(first.spec.standby?.databases, ["tienda", "ventas"]);
  assert.match(describeRole(first).join("\n"), /'b' stands by \('a' holds the databases\)[\s\S]*the DNS of the witnesses/);

  // b follows: a MySQL copy is one while it is cloned and not promoted.
  const follows = { pg: { replica: true }, mysql: { "stardust.dev/replica-of": "a/ventas", "stardust.dev/cloned": "true" } };
  assert.equal((await resolvePair(b, dir, io({ a: { pg: {}, mysql: {} }, b: follows }))).decision?.role, "standby");
  assert.equal((await resolvePair(a, dir, io({ a: { pg: {}, mysql: {} }, b: follows }))).decision?.role, "main");

  // After failover to b: no file changed, b is the main one, and a's apply would replace its databases.
  const promoted = { pg: { notes: mark }, mysql: { "stardust.dev/replica-of": "a/ventas", "stardust.dev/cloned": "true", "stardust.dev/promoted": "true", ...mark } };
  const main = await resolvePair(b, dir, io({ a: { pg: {}, mysql: {} }, b: promoted }));
  assert.equal(main.decision?.role, "main");
  assert.equal(main.spec, b);
  const old = await resolvePair(a, dir, io({ a: { pg: {}, mysql: {} }, b: promoted }));
  assert.equal(old.decision?.replaces, true);
  assert.match(describeRole(old).join("\n"), /apply first deletes tienda, ventas of 'a' from before the failover, disks included/);

  // A spec without a pair is left as it is, and needs no folder.
  const plain = parseSpec(text("c", "x").replace(/pair: .*\n/, ""));
  assert.deepEqual(await resolvePair(plain, undefined), { spec: plain });
  await assert.rejects(resolvePair(a, undefined), /give the spec file/);
});

test("planRole: a cluster that does not answer still gets its plan, with a warning", async () => {
  const dir = await folder();
  const said = await planRole(a, dir, io({ a: { down: true }, b: { pg: {}, mysql: {} } }));
  assert.equal(said.spec, a);
  assert.match(said.lines.join("\n"), /Warning: the role of 'a' in its pair could not be read: Cluster 'a' does not answer[\s\S]*apply reads it again/);
});

// --- The port of the databases, open to the other cluster without lines in the spec

test("withPeerInbound: opens the port of each engine of the pair to the nodes of the other cluster", async () => {
  const { withPeerInbound, openToPeer } = await import("../src/pair.js");
  const { SYNC } = await import("../src/postgres.js");
  const { MYSQL_SYNC } = await import("../src/mysql-sync.js");
  const opened = withPeerInbound(a, "b", ["198.51.100.4", "198.51.100.5"], undefined);
  assert.deepEqual(opened.inbound, [
    { port: SYNC.port, from: ["198.51.100.4/32", "198.51.100.5/32"], note: "Databases of the pair with b" },
    { port: MYSQL_SYNC.port, from: ["198.51.100.4/32", "198.51.100.5/32"], note: "Databases of the pair with b" },
  ]);
  // The other cluster is not there yet: nothing to open, and the spec is left as it is.
  assert.equal(withPeerInbound(a, "b", undefined, undefined), a);
  // Read from elsewhere (CI): the addresses of the last apply stay, so the port is not closed.
  assert.deepEqual(withPeerInbound(a, "b", undefined, opened).inbound, opened.inbound);
  // The other cluster has new nodes: the old addresses go, and what the spec lists itself stays.
  const own = parseSpec(text("a", "b", `inbound: [{ port: ${SYNC.port}, note: Reports, from: ["203.0.113.50/32"] }, { port: 9000, from: ["203.0.113.60/32"] }]`));
  assert.deepEqual(withPeerInbound(own, "b", ["198.51.100.9"], opened).inbound, [
    { port: SYNC.port, note: "Reports", from: ["203.0.113.50/32", "198.51.100.9/32"] },
    { port: 9000, from: ["203.0.113.60/32"] },
    { port: MYSQL_SYNC.port, from: ["198.51.100.9/32"], note: "Databases of the pair with b" },
  ]);

  const dir = await folder();
  const fake: PairIO = { cluster: async () => undefined, deployed: async (s) => (s.name === "b" ? { applied: parseSpec(text("b", "a")), addresses: ["198.51.100.4"] } : {}) };
  assert.deepEqual((await openToPeer(a, dir, fake)).inbound?.map((r) => r.from), [["198.51.100.4/32"], ["198.51.100.4/32"]]);
  const plain = parseSpec(text("c", "x").replace(/pair: .*\n/, ""));
  assert.equal(await openToPeer(plain, undefined, fake), plain);
});

test("a cluster of a pair serves its node ports on the public addresses from its first apply", async () => {
  const { compile } = await import("../src/compile.js");
  const patch = JSON.stringify(compile(a));
  assert.match(patch, /nodeport-addresses/);
  assert.doesNotMatch(JSON.stringify(compile(parseSpec(text("c", "x").replace(/pair: .*\n/, "")))), /nodeport-addresses/);
});

test("a port still closed in the other cluster of a pair: it opens it itself, no lines to add", async () => {
  const { requireOpen } = await import("../src/postgres.js");
  const b = parseSpec(text("b", "a"));
  assert.throws(() => requireOpen({ spec: b, applied: b }, 30432, "Replica", ["198.51.100.4"]), /does not let 198\.51\.100\.4 reach port 30432\. As one of a pair, 'b' opens it[\s\S]*run plan and apply of 'b' again/);
  const opened = { ...b, inbound: [{ port: 30432, from: ["198.51.100.4/32"] }] };
  assert.doesNotThrow(() => requireOpen({ spec: b, applied: opened }, 30432, "Replica", ["198.51.100.4"]));
});
