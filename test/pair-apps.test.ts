import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { describeClusterSteps } from "../src/cluster-steps.js";
import { compile } from "../src/compile.js";
import type { Kubectl } from "../src/ingress.js";
import { asRole, describeRole, markRole, readPeer, resolvePair, ROLE_MARK, type PairIO } from "../src/pair.js";
import { TOOK_OVER, TOOK_OVER_AT } from "../src/rejoin.js";
import { parseSpec, type Spec } from "../src/spec.js";
import { failover } from "../src/standby.js";

// A pair without databases: the apps use one outside both clusters (such as AWS RDS).
const text = (name: string, other: string, region = "nyc3") => `name: ${name}
provider: digitalocean
region: ${region}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, loadBalancer: { ports: [{ listen: 443, target: 30443 }] } }]
providers: { digitalocean: { sshKeys: ["1"] } }
platform: { storage: true, redis: [{ name: cache }] }
pair: { with: ${other}.yaml, traffic: { witness: [testigo.yaml] } }
apps:
  - { name: web, image: ghcr.io/acme/shop:main, port: 8080, domain: shop.example.com, redis: cache }
  - { name: cola, image: ghcr.io/acme/shop:main, command: [php, artisan, queue:work], redis: cache }
`;
const a = parseSpec(text("a", "b"));
const b = parseSpec(text("b", "a", "tor1"));

async function folder(bText = text("b", "a", "tor1")) {
  const dir = await mkdtemp(path.join(tmpdir(), "stardust-pair-apps-"));
  await writeFile(path.join(dir, "a.yaml"), text("a", "b"));
  await writeFile(path.join(dir, "b.yaml"), bText);
  return dir;
}

/** Each cluster by the annotations of its role mark; undefined when not deployed from here, null when it has no mark. */
const io = (marks: Record<string, Record<string, string> | null | undefined>): PairIO => ({
  deployed: async () => ({}),
  cluster: async (spec: Spec) => {
    const notes = marks[spec.name];
    if (notes === undefined) return undefined;
    return async (args: string[]) => {
      const line = args.join(" ");
      if (line.startsWith(`get configmap ${ROLE_MARK.name} -n ${ROLE_MARK.namespace}`)) return notes ? JSON.stringify({ metadata: { annotations: notes } }) : "";
      if (line.includes("statefulset") || line.includes("cnpg")) throw new Error(`a pair without databases looked for one: ${line}`);
      return "";
    };
  },
});
const MAIN = { "stardust.dev/role": "main" };
const STANDBY = { "stardust.dev/role": "standby" };
const tookOver = (from: string, at: string) => ({ ...MAIN, [TOOK_OVER]: from, [TOOK_OVER_AT]: at });

test("spec: a pair or a standby may hold no databases, and then needs no disks", () => {
  assert.deepEqual(a.pair?.databases, []);
  const standby = parseSpec(text("b", "a").replace(/pair: .*\n/, "standby: { of: a.yaml }\n"));
  assert.deepEqual(standby.standby?.databases, []);
});

test("readPeer: both specs hold no databases, or the same ones", async () => {
  assert.equal((await readPeer(a, await folder())).name, "b");
  const withDb = text("b", "a").replace("platform: { storage: true, redis: [{ name: cache }] }", "platform: { storage: true, mysql: [{ name: ventas }], redis: [{ name: cache }] }").replace("pair: { with: a.yaml,", "pair: { with: a.yaml, databases: [ventas],");
  await assert.rejects(readPeer(a, await folder(withDb)), /'ventas' is in the pair of 'b' and not in the pair of 'a'/);
});

test("resolvePair: without databases the role is read from the mark of each cluster", async () => {
  const dir = await folder();
  // The first one applied is the main one; the second stands by for it.
  const first = await resolvePair(a, dir, io({ a: null }));
  assert.equal(first.decision?.role, "main");
  assert.match(describeRole(first).join("\n"), /'a' is the main cluster[\s\S]*apply marks it as the main one/);
  const second = await resolvePair(b, dir, io({ a: MAIN, b: null }));
  assert.deepEqual(second.decision, { role: "standby", why: "'a' is the main cluster" });
  assert.deepEqual(second.spec.standby, { of: "a.yaml", databases: [], traffic: { witness: ["testigo.yaml"] } });
  assert.match(describeRole(second).join("\n"), /'b' stands by[\s\S]*apply marks it as the standby and puts the DNS of the witnesses in front/);
  assert.equal((await resolvePair(b, dir, io({ a: MAIN, b: STANDBY }))).decision?.why, "it stands by for 'a'");

  // After a failover to b, with no file changed: b is the main one and a stands by, with nothing to delete.
  const after = { a: MAIN, b: tookOver("a", "2026-12-08T10:00:00.000Z") };
  const main = await resolvePair(b, dir, io(after));
  assert.deepEqual([main.decision?.role, main.decision?.tookOver], ["main", true]);
  const old = await resolvePair(a, dir, io(after));
  assert.deepEqual([old.decision?.role, old.decision?.replaces], ["standby", true]);
  assert.doesNotMatch(describeRole(old).join("\n"), /deletes|replace-databases/);
  // Once a is applied as the standby, the failover has nothing left to finish.
  assert.equal((await resolvePair(b, dir, io({ a: STANDBY, b: after.b }))).decision?.tookOver, false);

  // Both marked main with no failover between them: it cannot tell, and says how to fix it.
  await assert.rejects(resolvePair(b, dir, io({ a: MAIN, b: MAIN })), /both marked as the main one[\s\S]*kubectl delete configmap stardust-pair -n kube-system/);
});

test("markRole: the main one keeps its marks; the standby loses them, as a database copied again", async () => {
  const calls: string[] = [];
  const run: Kubectl = async (args) => (calls.push(args.join(" ")), "");
  await markRole(run, "standby");
  await markRole(run, "main", "a", new Date("2026-12-08T10:00:00Z"));
  await markRole(run, "main");
  assert.deepEqual(calls.filter((c) => c.startsWith("annotate")), [
    `annotate configmap stardust-pair -n kube-system --overwrite stardust.dev/role=standby ${TOOK_OVER}- ${TOOK_OVER_AT}-`,
    `annotate configmap stardust-pair -n kube-system --overwrite stardust.dev/role=main ${TOOK_OVER}=a ${TOOK_OVER_AT}=2026-12-08T10:00:00.000Z`,
    "annotate configmap stardust-pair -n kube-system --overwrite stardust.dev/role=main",
  ]);
});

test("apply of a pair without databases: marks the role, follows nothing, and opens no database port", () => {
  const mainSteps = describeClusterSteps(a, undefined).join("\n");
  assert.match(mainSteps, /Mark this cluster as the main one of its pair/);
  const standbySteps = describeClusterSteps(asRole(b, "standby"), undefined).join("\n");
  assert.match(standbySteps, /Mark this cluster as the one that stands by of its pair/);
  assert.doesNotMatch(standbySteps, /Follow, in sync|deletes this one's databases/);
  assert.match(standbySteps, /Put the DNS of the witnesses in front of both clusters/);
  assert.doesNotMatch(JSON.stringify(compile(a)), /nodeport-addresses/);
});

test("failover of a pair without databases: stops the old main's apps, moves the mark, starts the apps", async () => {
  const order: string[] = [];
  const mainCalls: string[] = [];
  const run: Kubectl = async (args) => {
    if (args[0] === "annotate") order.push(args.find((x) => x.startsWith(`${TOOK_OVER}=`)) ?? "annotate");
    return "";
  };
  const said = await failover(asRole(b, "standby"), run, { spec: a, run: async (args) => (mainCalls.push(args[0]!), "") }, {
    reachable: async () => true,
    startApps: async () => (order.push("apps"), "Running: web, cola"),
  });
  assert.deepEqual(mainCalls, ["delete", "scale"]);
  assert.deepEqual(order, [`${TOOK_OVER}=a`, "apps"]);
  assert.doesNotMatch(said, /Promoted|databases are still there/);
  assert.match(said, /main one of the pair\. No spec needs a change[\s\S]*it becomes the standby, and its apps without a port stay stopped/);
});

test("lint: a pair or standby on DigitalOcean without a cache is told to keep the Talos image in the account", async () => {
  const { lint } = await import("../src/lint.js");
  const hint = (s: Spec) => lint(s).map((f) => f.message).find((m) => m.startsWith("No cache"));
  assert.match(hint(a) ?? "", /regions: \[nyc3\]/);
  assert.equal(hint(parseSpec(text("a", "b").replace("name: a\n", "name: a\ncache: cache.yaml\n"))), undefined);
  assert.equal(hint(parseSpec(text("a", "b").replace(/pair: .*\n/, ""))), undefined);
});

test("lint: an app with a domain and traffic between two clusters is told to give a healthcheck", async () => {
  const { lint } = await import("../src/lint.js");
  const said = (s: Spec) => lint(s).map((f) => f.message).filter((m) => m.includes("has no healthcheck"));
  // The web of the pair above has a domain, traffic and no healthcheck.
  assert.match(said(a).join("\n"), /App 'web' has no healthcheck[\s\S]*healthcheck: \/up/);
  assert.deepEqual(said(parseSpec(text("a", "b").replace("domain: shop.example.com,", "domain: shop.example.com, healthcheck: /up,"))), []);
  // Without traffic, nobody asks.
  assert.deepEqual(said(parseSpec(text("a", "b").replace(", traffic: { witness: [testigo.yaml] }", ""))), []);
});
