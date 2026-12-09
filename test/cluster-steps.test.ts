import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterSteps, describeClusterSteps, report, type ClusterStep } from "../src/cluster-steps.js";
import { parseSpec, type Spec } from "../src/spec.js";
import { planSteps, type StepResult } from "../src/steps.js";

const LB = "loadBalancer: { ports: [{ listen: 80, target: 30080 }, { listen: 443, target: 30443 }] }";
const spec = (rest: string, provider = "digitalocean", region = "nyc3") => parseSpec(`
name: shop
provider: ${provider}
region: ${region}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, ${LB} }]
${rest}`);

/** Nothing is run here: building the steps must not touch the cluster. */
const untouched = { dir: "", run: async () => assert.fail("building the steps ran kubectl"), opts: {} };
const stepsOf = (s: Spec, previous?: Spec) => clusterSteps(s, previous, untouched);
const ids = (steps: ClusterStep[]) => steps.map((s) => s.id);

const PLATFORMS = [
  "",
  "platform: { storage: true }",
  "platform: { storage: true, postgres: [{ name: blog }] }",
  "platform: { storage: true, mysql: [{ name: tienda }] }",
  "platform: { storage: true, redis: [{ name: cola }] }",
  "platform: { storage: true, mysql: [{ name: tienda }, { name: otra }], postgres: [{ name: blog }, { name: wiki, instances: 1 }], redis: [{ name: cola }] }",
];
const APPS = [
  "",
  "apps: []",
  "apps:\n  - { name: web, image: ghcr.io/acme/web, port: 3000, domain: shop.example.com }",
  "apps:\n  - { name: web, image: ghcr.io/acme/web, port: 3000, domain: shop.example.com, database: blog, redis: cola }\n  - { name: jobs, image: ghcr.io/acme/jobs, database: tienda }",
];

/** Every spec the pieces above make that the spec itself accepts. */
function specs(): Spec[] {
  const out: Spec[] = [];
  for (const platform of PLATFORMS) {
    for (const apps of APPS) {
      try {
        out.push(spec(`${platform}\n${apps}`));
      } catch {
        // An app that names a database the platform does not have.
      }
    }
  }
  return out;
}

test("for any spec, the steps are a plan in which each comes after what it needs", () => {
  const all = specs();
  assert.ok(all.length >= 16, `only ${all.length} specs`);
  for (const s of all) {
    const steps = stepsOf(s);
    const plan = planSteps(steps);
    const seen = new Set<string>();
    for (const step of plan.steps) {
      // One at a time, the order they are listed in is the order they run in.
      assert.ok(step.needs.every((n) => seen.has(n)), `${step.id} is listed before something it needs: ${step.needs.join(", ")}`);
      seen.add(step.id);
    }
  }
});

test("for any spec, every database comes after the volumes, while cert-manager and the operator need none", () => {
  for (const s of specs()) {
    const { stages } = planSteps(stepsOf(s));
    const stage = (id: string) => stages.findIndex((st) => st.some((x) => x.id === id));
    const databases = stages.flat().filter((x) => /^(mysql|postgres:|redis)/.test(x.id));
    for (const db of databases) assert.ok(stage("storage") >= 0 && stage("storage") < stage(db.id), `${db.id} may run before the volumes`);
  }
});

test("PostgreSQL is installed part by part, and each database after all of them", () => {
  const steps = stepsOf(spec("platform: { storage: true, mysql: [{ name: tienda }], postgres: [{ name: blog }], redis: [{ name: cola }] }"));
  assert.deepEqual(ids(steps), ["storage", "mysql", "mysql:tienda", "cert-manager", "cloudnative-pg", "postgres-backups", "postgres:blog", "redis:cola", "telemetry"]);
  const needs = Object.fromEntries(steps.map((s) => [s.id, s.needs]));
  assert.deepEqual(needs["cloudnative-pg"], ["cert-manager"]);
  assert.deepEqual(needs["postgres-backups"], ["cloudnative-pg"]);
  assert.deepEqual(needs["postgres:blog"], ["postgres-backups", "storage"]);
  assert.deepEqual(needs["mysql:tienda"], ["mysql", "storage"]);
  // After the databases, so each gets its exporter.
  assert.deepEqual(needs.telemetry, ["mysql:tienda", "postgres:blog", "redis:cola"]);
  assert.ok(steps.every((s) => s.group === "platform"));
});

test("the apps come after the databases they use and what publishes them, never at once with cert-manager", () => {
  const s = spec(`platform: { storage: true, mysql: [{ name: tienda }], postgres: [{ name: blog }], redis: [{ name: cola }] }\n${APPS[3]}`);
  const needs = Object.fromEntries(stepsOf(s).map((x) => [x.id, x.needs]));
  // Traefik is installed while the databases are made; the check and the apps read theirs, so they wait.
  assert.deepEqual(needs["apps-check"], ["postgres:blog", "redis:cola", "mysql:tienda", "cert-manager"]);
  assert.deepEqual(needs.ingress, ["cert-manager"]);
  assert.deepEqual(needs.apps, ["apps-check", "ingress", "postgres:blog", "redis:cola", "mysql:tienda", "cert-manager"]);
  assert.deepEqual(needs["cert-manager"], [], "it does not wait for the volumes");
  const { stages } = planSteps(stepsOf(s));
  assert.deepEqual(stages[0]!.map((x) => x.id), ["storage", "cert-manager"], "the volumes and cert-manager start together");
  // Without a domain nothing is published.
  assert.deepEqual(ids(stepsOf(spec("apps:\n  - { name: jobs, image: ghcr.io/acme/jobs }"))), ["apps-check", "apps"]);
});

test("the apps are a step when the spec has the section, or the cluster had apps to delete", () => {
  const none = spec("");
  const withApps = spec(APPS[2]!);
  assert.deepEqual(ids(stepsOf(none)), []);
  assert.deepEqual(ids(stepsOf(spec("apps: []"))), ["apps-check", "apps"]);
  assert.deepEqual(stepsOf(none, withApps).map((x) => x.title).slice(1), ["Apps: delete the ones the cluster has"]);
});

test("a standby follows after its platform, and the traffic after its apps", () => {
  const s = spec(`platform: { storage: true }\nstandby: { of: a.yaml, databases: [tienda], traffic: cloudflare }\n${APPS[2]}`, "digitalocean", "tor1");
  const steps = stepsOf(s);
  assert.deepEqual(steps.map((x) => `${x.group}/${x.id}`), ["platform/storage", "platform/telemetry", "standby/standby", "apps/apps-check", "apps/ingress", "apps/apps", "traffic/traffic"]);
  const needs = Object.fromEntries(steps.map((x) => [x.id, x.needs]));
  assert.deepEqual(needs.standby, ["storage", "telemetry"]);
  assert.deepEqual(needs.traffic, ["standby", "apps-check", "ingress", "apps"]);
});

test("the main cluster of a pair with Cloudflare in front keeps its address there; with the witnesses' DNS it has no such step", () => {
  const pair = (traffic: string) => spec(`platform: { storage: true, postgres: [{ name: tienda }] }\npair: { with: b.yaml, databases: [tienda], traffic: ${traffic} }\n${APPS[2]}`);
  const steps = stepsOf(pair("cloudflare"));
  assert.deepEqual(steps.filter((x) => x.group === "traffic").map((x) => [x.id, x.title, x.needs]), [["traffic", "Keep this cluster's address in Cloudflare's load balancer", []]]);
  assert.ok(!stepsOf(pair("{ witness: [t.yaml] }")).some((x) => x.group === "traffic"));
});

test("on Vultr with the setup key, the nodes are allowed before the volumes", () => {
  const before = process.env.STARDUST_VULTR_SETUP_KEY;
  process.env.STARDUST_VULTR_SETUP_KEY = "key";
  try {
    const steps = stepsOf(spec("platform: { storage: true }", "vultr", "ewr"));
    assert.deepEqual(ids(steps).slice(0, 2), ["vultr-access", "storage"]);
    assert.deepEqual(steps[1]!.needs, ["vultr-access"]);
    assert.deepEqual(ids(stepsOf(spec("platform: { storage: true }"))), ["storage", "telemetry"], "not on another provider");
  } finally {
    if (before === undefined) delete process.env.STARDUST_VULTR_SETUP_KEY;
    else process.env.STARDUST_VULTR_SETUP_KEY = before;
  }
});

test("plan lists the steps apply runs, numbered", () => {
  const s = spec(`platform: { storage: true, postgres: [{ name: blog }] }\n${APPS[2]}`);
  assert.deepEqual(describeClusterSteps(s, undefined), [
    "After the machines, apply does these steps inside the cluster, several at once when they do not need each other, and says how long each took:",
    "  1. Volumes on DigitalOcean disks",
    "  2. cert-manager, for the certificates PostgreSQL uses inside the cluster",
    "  3. CloudNativePG, the PostgreSQL operator (after 2)",
    "  4. The backups plugin of PostgreSQL (after 3)",
    "  5. PostgreSQL 'blog' (2 x 10 GiB) (after 4, 1)",
    "  6. No telemetry: taken out, if the cluster had it (after 5)",
    "  7. Check that the images of the apps exist and their secret variables can be read (after 2)",
    "  8. Traefik, cert-manager and the Let's Encrypt issuer, to publish the apps over HTTPS (after 2)",
    "  9. Apps: web (after 7, 8, 2)",
  ]);
  assert.deepEqual(describeClusterSteps(spec(""), undefined), [], "nothing to do after the machines");
});

test("apply says what each group did, which step failed, what was not done and how long each took", () => {
  const steps = stepsOf(spec(`platform: { storage: true, postgres: [{ name: blog }] }\n${APPS[2]}`));
  const result = (id: string, r: Partial<StepResult<ClusterStep>>): StepResult<ClusterStep> => ({ step: steps.find((x) => x.id === id)!, status: "done", ms: 0, lines: [], ...r });
  const text = report([
    result("storage", { ms: 48_000, lines: ["Volumes: ready."] }),
    result("cert-manager", { ms: 31_000 }),
    result("cloudnative-pg", { status: "failed", ms: 300_000, error: new Error("deployment exceeded its progress deadline\nmore") }),
    result("postgres-backups", { status: "skipped" }),
    result("apps", { status: "skipped" }),
  ]);
  assert.deepEqual(text, [
    "Platform:",
    "  Volumes: ready.",
    "Warning: the cluster was changed, but its platform was not installed, nor its apps: deployment exceeded its progress deadline\nFix that and run the platform command with --yes, then apps --yes.",
    "The step that failed: CloudNativePG, the PostgreSQL operator. Not done because of it: The backups plugin of PostgreSQL; Apps: web.",
    "Time of each step:",
    "  Volumes on DigitalOcean disks: 48 s",
    "  cert-manager, for the certificates PostgreSQL uses inside the cluster: 31 s",
    "  CloudNativePG, the PostgreSQL operator: failed after 5 min 0 s",
  ]);
  assert.deepEqual(report([]), []);
  const fine = report([result("storage", { ms: 1_000, lines: ["Volumes: ready."] }), result("apps", { ms: 2_000, lines: ["Running:\n  web"] })]);
  assert.deepEqual(fine, ["Platform:", "  Volumes: ready.", "Running:\n  web", "Time of each step:", "  Volumes on DigitalOcean disks: 1 s", "  Apps: web: 2 s"]);
});
