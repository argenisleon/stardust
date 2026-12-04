import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CANINE, canineManifests, canineWarnings, ingressManifests, installCanine, issuerManifest, loadSecrets } from "../src/canine.js";
import { parseSpec } from "../src/spec.js";

const spec = (ports = "[{ listen: 80, target: 30080 }, { listen: 443, target: 30443 }]") =>
  parseSpec(`
name: demo
provider: hetzner
region: nbg1
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools:
  - { name: web, count: 2, loadBalancer: { ports: ${ports} } }`);
const secrets = { secretKeyBase: "key", dbPassword: "pw" };
const find = (items: any[], kind: string, name: string) => items.find((i) => i.kind === kind && i.metadata.name === name);

test("nothing of Canine asks the cloud for volumes or load balancers, and the panel is not published", () => {
  const items = [...ingressManifests(), ...canineManifests(spec(), secrets)] as any[];
  assert.ok(!items.some((i) => i.kind === "PersistentVolumeClaim" || i.kind === "Ingress" || i.spec?.type === "LoadBalancer"));
  assert.equal(find(items, "Service", "canine").spec.type, undefined);
  assert.deepEqual(find(items, "Service", "traefik").spec.ports.map((p: any) => [p.port, p.nodePort]), [[80, 30080], [443, 30443]]);
});

test("Traefik keeps accepting connections while it stops, within the time it is given, and spreads its new pods", () => {
  const pod = find(ingressManifests() as any[], "Deployment", "traefik").spec.template.spec;
  const graces = pod.containers[0].args.flatMap((a: string) => a.match(/^--entrypoints\.(\w+)\.transport\.lifecycle\.requestacceptgracetimeout=(\d+)s$/)?.slice(1, 3) ?? []);
  assert.deepEqual(graces, ["web", "10", "websecure", "10"]);
  // Traefik then gives the last requests 10 s by default.
  assert.ok(pod.terminationGracePeriodSeconds > 10 + 10);
  assert.deepEqual(pod.topologySpreadConstraints[0].matchLabelKeys, ["pod-template-hash"]);
});

test("only the database and the builder get a privileged namespace", () => {
  const items = [...ingressManifests(), ...canineManifests(spec(), secrets)] as any[];
  const levels = Object.fromEntries(items.filter((i) => i.kind === "Namespace").map((i) => [i.metadata.name, i.metadata.labels["pod-security.kubernetes.io/enforce"]]));
  assert.deepEqual(levels, { "stardust-ingress": "restricted", canine: "baseline", "canine-db": "privileged", "canine-k8s-builder": "privileged" });
});

test("the database stays on a machine that is never deleted, and images are pinned", () => {
  const items = canineManifests(spec(), secrets) as any[];
  const db = find(items, "Deployment", "canine-postgres").spec.template.spec;
  assert.equal(db.nodeSelector["kubernetes.io/hostname"], "demo-cp-1");
  for (const d of [...items, ...(ingressManifests() as any[])].filter((i) => i.kind === "Deployment")) {
    for (const c of d.spec.template.spec.containers) assert.match(c.image, /@sha256:[0-9a-f]{64}$/, c.name);
  }
});

test("passwords are only in secrets, and are kept on a second install", async () => {
  const fresh = await loadSecrets(async () => "");
  assert.notEqual(fresh.dbPassword, (await loadSecrets(async () => "")).dbPassword);
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const stored = JSON.stringify({ data: { "secret-key-base": b64("k1"), "db-password": b64("p1") } });
  assert.deepEqual(await loadSecrets(async () => stored), { secretKeyBase: "k1", dbPassword: "p1" });
  await assert.rejects(loadSecrets(async () => JSON.stringify({ data: {} })), /not created by stardust/);
  const items = canineManifests(spec(), { secretKeyBase: "SECRETKEY", dbPassword: "SECRETPW" });
  assert.doesNotMatch(JSON.stringify(items.filter((i) => i.kind !== "Secret")), /SECRETKEY|SECRETPW/);
});

test("installs in order, waits for cert-manager and changes nothing with a bad address", async () => {
  const calls: string[] = [];
  let issuerFailures = 2;
  const run = async (args: string[], stdin?: string) => {
    if (stdin?.includes("ClusterIssuer") && stdin.includes("cert-manager.io/v1") && issuerFailures-- > 0) throw new Error("webhook not ready");
    calls.push(args[0] === "apply" ? `apply ${stdin ? JSON.parse(stdin).items.at(-1).kind : "cert-manager"}` : `${args[0]} ${args[2] ?? ""}`);
    return "";
  };
  const out = await installCanine(spec(), ".", "ops@example.com", { run, sleep: async () => {} });
  assert.match(out, /port-forward svc\/canine/);
  assert.ok(calls.indexOf("apply ClusterIssuer") > calls.indexOf("rollout deployment/cert-manager-webhook"));
  assert.equal(calls.filter((c) => c === "apply Deployment").length, 1, "the worker is applied on its own");
  assert.ok(calls.indexOf("apply Deployment") > calls.indexOf("rollout deployment/canine"), "once the database schema exists");
  assert.ok(calls.indexOf("rollout deployment/canine") > calls.indexOf("rollout deployment/canine-postgres"));

  calls.length = 0;
  await assert.rejects(installCanine(spec(), ".", "nobody", { run }), /--email/);
  assert.ok(!("email" in (issuerManifest() as any).spec.acme), "no address is sent unless one is given");
  assert.deepEqual(calls, []);
});

test("warns when the load balancer does not lead to the ingress", () => {
  assert.deepEqual(canineWarnings(spec()), []);
  assert.equal(canineWarnings(spec("[{ listen: 443, target: 30443 }]")).length, 1);
  assert.match(canineWarnings(spec("[{ listen: 443, target: 30443 }]"))[0]!, /certificates/);
});

test("the example with Canine leads to the ingress", () => {
  const example = parseSpec(readFileSync(new URL("../examples/digitalocean-canine.yaml", import.meta.url), "utf8"));
  assert.deepEqual(canineWarnings(example), []);
  assert.equal(CANINE.buildNamespace, "canine-k8s-builder", "Canine's default, so it uses the one prepared for it");
});
