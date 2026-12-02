import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { compile } from "../src/compile.js";
import { estimate } from "../src/cost.js";
import { toMermaid } from "../src/diagram.js";
import * as engine from "../src/engine.js";
import { lint } from "../src/lint.js";
import { scale } from "../src/scale.js";
import { expandLbs, expandNodes, parseSpec, PROVIDERS, SpecError, type Provider } from "../src/spec.js";

const example = (name: string) => parseSpec(readFileSync(new URL(`../examples/${name}.yaml`, import.meta.url), "utf8"));

/** A highly available cluster with a pool load balancer, entirely on one provider. */
const allOn = (provider: Provider, region: string) =>
  parseSpec(`
name: t-${provider}
adminCidrs: ["203.0.113.7/32"]
controlPlane: { provider: ${provider}, region: ${region}, count: 3 }
pools:
  - { name: web-app, provider: ${provider}, region: ${region}, count: 2, size: medium, loadBalancer: { ports: [{ listen: 443, target: 30443 }] } }
providers: { digitalocean: { sshKeys: ["1"] } }
`);
const REGION: Record<Provider, string> = { hetzner: "nbg1", vultr: "ewr", digitalocean: "nyc3" };

test("rejects invalid specs with a readable message", () => {
  assert.throws(() => parseSpec("name: Bad_Name\nadminCidrs: []\ncontrolPlane: { provider: aws, region: x }"), (err: Error) => {
    assert.ok(err instanceof SpecError);
    assert.match(err.message, /name/);
    assert.match(err.message, /controlPlane.provider/);
    assert.match(err.message, /adminCidrs/);
    return true;
  });
  assert.throws(() => parseSpec("name: a\nadminCidrs: ['1.2.3.4/32']\ncontrolPlane: { provider: vultr, region: ewr, count: 2 }"), SpecError);
  assert.throws(
    () => parseSpec("name: a\nadminCidrs: ['1.2.3.4/32']\ncontrolPlane: { provider: vultr, region: ewr }\npools: [{name: x, provider: vultr, region: ewr, count: 1}, {name: x, provider: vultr, region: ewr, count: 1}]"),
    /duplicate pool name/,
  );
});

test("expands nodes and load balancers", () => {
  const spec = example("multicloud-ha");
  assert.deepEqual(expandNodes(spec).map((n) => n.name), ["orbit-cp-1", "orbit-cp-2", "orbit-cp-3", "orbit-latam-1", "orbit-latam-2", "orbit-us-1", "orbit-us-2"]);
  assert.deepEqual(expandLbs(spec).map((l) => `${l.kind}:${l.provider}`), ["api:hetzner", "pool:vultr"]);
  assert.deepEqual(expandLbs(example("hetzner-small")).map((l) => l.kind), ["pool"], "a single control plane needs no API load balancer");
});

test("lint reports deploy blockers and risks", () => {
  const messages = (yaml: string) => lint(parseSpec(yaml)).map((f) => `${f.level}: ${f.message}`).join("\n");
  const base = "name: a\nadminCidrs: ['0.0.0.0/0']\n";
  assert.match(messages(base + "controlPlane: { provider: digitalocean, region: nyc3 }"), /error: DigitalOcean nodes need/);
  assert.match(messages(base + "controlPlane: { provider: vultr, region: sao, count: 3 }"), /error: .*no load balancers in region 'sao'/);
  assert.match(messages(base + "controlPlane: { provider: hetzner, region: mars }"), /warning: .*region 'mars'/);
  assert.match(messages(base + "controlPlane: { provider: hetzner, region: nbg1 }"), /0\.0\.0\.0\/0/);
  assert.deepEqual(lint(allOn("hetzner", "nbg1")), []);
});

test("estimates cost per currency, including regional surcharges", () => {
  assert.deepEqual(estimate(example("multicloud-ha")).totals, { EUR: 25.46, USD: 138 });
  const sao = parseSpec("name: a\nadminCidrs: ['1.2.3.4/32']\ncontrolPlane: { provider: vultr, region: sao }");
  assert.deepEqual(estimate(sao).totals, { USD: 30 });
});

test("scales horizontally and vertically without touching the input", () => {
  const spec = example("hetzner-small");
  const out = scale(spec, { target: "web", count: 4 });
  assert.equal(spec.pools[0]!.count, 2);
  assert.equal(out.spec.pools[0]!.count, 4);
  assert.deepEqual(out.affected.added, ["web_3", "web_4"]);
  assert.ok(out.after.totals.EUR! > out.before.totals.EUR!);

  const up = scale(spec, { target: "web", size: "large" });
  assert.equal(up.spec.pools[0]!.size, "large");
  assert.deepEqual(up.affected.resized, ["web_1", "web_2"]);
  assert.match(up.warnings.join(" "), /reboots/);

  assert.match(scale(spec, { target: "web", count: 1 }).warnings.join(" "), /drains each node/);
  assert.equal(scale(spec, { target: "controlPlane", count: 3 }).spec.controlPlane.count, 3);
  assert.throws(() => scale(spec, { target: "controlPlane", count: 2 }), SpecError);
  assert.throws(() => scale(spec, { target: "nope", count: 2 }), /Unknown scale target/);
  assert.throws(() => scale(spec, { target: "web" }), /Nothing to scale/);
});

test("diagram shows every node and highlights scaling changes", () => {
  const spec = example("multicloud-ha");
  const diagram = toMermaid(spec);
  for (const n of expandNodes(spec)) assert.ok(diagram.includes(n.name), n.name);
  assert.match(diagram, /hetzner_nbg1 <-\. "WireGuard" \.-> vultr_scl/);
  const scaled = scale(spec, { target: "us", count: 3 });
  assert.match(toMermaid(scaled.spec, scaled.affected), /us_3\[.*\]:::added/);
});

test("compile only declares what the spec uses and never opens the Talos API to everyone", () => {
  const tf = compile(example("hetzner-small")) as any;
  assert.deepEqual(Object.keys(tf.terraform.required_providers).sort(), ["hcloud", "talos"]);
  assert.deepEqual(Object.keys(tf.resource.hcloud_server), ["cp_1", "web_1", "web_2"]);
  assert.equal(tf.resource.hcloud_load_balancer.lb_api, undefined);
  for (const fw of Object.values<any>(tf.resource.hcloud_firewall)) {
    for (const rule of fw.rule) {
      if (rule.port === "50000" || rule.port === "6443") assert.ok(!rule.source_ips.includes("0.0.0.0/0"), rule.description);
    }
  }
  assert.equal(tf.resource.hcloud_server.cp_1.firewall_ids.length, 1, "firewall is attached at creation");
});

const tofu = process.env.STARDUST_TOFU ?? "tofu";
let hasTofu = true;
try {
  execFileSync(tofu, ["version"], { stdio: "ignore" });
} catch {
  hasTofu = false;
}

for (const provider of PROVIDERS) {
  test(`generated configuration passes tofu validate: ${provider}`, { skip: !hasTofu && "OpenTofu not installed" }, async () => {
    await engine.validate(allOn(provider, REGION[provider]), mkdtempSync(path.join(tmpdir(), "stardust-")));
  });
}
test("generated configuration passes tofu validate: three providers in one cluster", { skip: !hasTofu && "OpenTofu not installed" }, async () => {
  await engine.validate(example("multicloud-ha"), mkdtempSync(path.join(tmpdir(), "stardust-")));
});
