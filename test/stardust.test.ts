import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tempDir } from "./tmp.js";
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
provider: ${provider}
region: ${region}
controlPlane: { count: 3 }
pools:
  - { name: web-app, count: 2, size: medium, loadBalancer: { ports: [{ listen: 443, target: 30443 }] } }
providers: { digitalocean: { sshKeys: ["1"] } }
`);
const REGION: Record<Provider, string> = { hetzner: "nbg1", vultr: "ewr", digitalocean: "nyc3", gcp: "us-central1", aws: "us-east-1" };

test("rejects invalid specs with a readable message", () => {
  assert.throws(() => parseSpec("name: Bad_Name\nprovider: azure\nregion: x\nadminCidrs: []\ncontrolPlane: {}"), (err: Error) => {
    assert.ok(err instanceof SpecError);
    assert.match(err.message, /name/);
    assert.match(err.message, /provider/);
    assert.match(err.message, /adminCidrs/);
    return true;
  });
  assert.throws(() => parseSpec("name: a\nprovider: vultr\nregion: ewr\ncontrolPlane: {}"), /- adminCidrs: Required$/m, "a missing field says Required");
  assert.throws(() => parseSpec("name: a\nprovider: vultr\nregion: ewr\nadminCidrs: ['1.2.3.4/32']\ncontrolPlane: { count: 2 }"), SpecError);
  assert.throws(() => parseSpec("name: a\nprovider: hetzner\nregion: nbg1\nadminCidrs: ['1.2.3.4/32']\ncontrolPlane: { provider: vultr }"), /controlPlane/, "provider is set per cluster, not per group");
  assert.throws(
    () => parseSpec("name: a\nprovider: vultr\nregion: ewr\nadminCidrs: ['1.2.3.4/32']\ncontrolPlane: {}\npools: [{name: x, count: 1}, {name: x, count: 1}]"),
    /duplicate pool name/,
  );
});

test("expands nodes and load balancers", () => {
  const spec = example("vultr-ha");
  assert.deepEqual(expandNodes(spec).map((n) => n.name), ["orbit-latam-cp-1", "orbit-latam-cp-2", "orbit-latam-cp-3", "orbit-latam-web-1", "orbit-latam-web-2"]);
  assert.ok(expandNodes(spec).every((n) => n.provider === "vultr" && n.region === "scl"));
  assert.deepEqual(expandLbs(spec).map((l) => `${l.kind}:${l.provider}`), ["api:vultr", "pool:vultr"]);
  assert.deepEqual(expandLbs(example("hetzner-small")).map((l) => l.kind), ["pool"], "a single control plane needs no API load balancer");
});

test("lint reports deploy blockers and risks", () => {
  const messages = (yaml: string) => lint(parseSpec(yaml)).map((f) => `${f.level}: ${f.message}`).join("\n");
  const base = (provider: string, region: string, cp = 1) => `name: a\nprovider: ${provider}\nregion: ${region}\nadminCidrs: ['0.0.0.0/0']\ncontrolPlane: { count: ${cp} }`;
  assert.doesNotMatch(messages(base("digitalocean", "nyc3")), /error/, "without sshKeys the cluster makes its own key");
  assert.match(messages(base("vultr", "sao", 3)), /error: .*no load balancers in region 'sao'/);
  assert.match(messages(base("hetzner", "mars")), /warning: Region 'mars'/);
  assert.match(messages(base("hetzner", "nbg1")), /0\.0\.0\.0\/0/);
  assert.deepEqual(lint(allOn("digitalocean", "nyc3")), []);
  assert.match(messages(base("hetzner", "nbg1", 3)), /warning: On Hetzner.*without applying adminCidrs/);
  assert.doesNotMatch(messages(base("hetzner", "nbg1", 1)), /without applying adminCidrs/, "no API load balancer");
  assert.match(messages(base("vultr", "scl", 3)), /warning: On Vultr.*has not been tested/);
  assert.doesNotMatch(messages(base("gcp", "us-central1", 3)), /without applying adminCidrs/, "an access policy applies them");
});

test("estimates cost per currency, including regional surcharges", () => {
  assert.deepEqual(estimate(example("hetzner-small")).totals, { EUR: 25.46 });
  assert.deepEqual(estimate(example("vultr-ha")).totals, { USD: 160 });
  const sao = parseSpec("name: a\nprovider: vultr\nregion: sao\nadminCidrs: ['1.2.3.4/32']\ncontrolPlane: {}");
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

test("resizing down depends on how each provider resizes", () => {
  const sized = (name: string) => scale(example(name), { target: "web", size: "medium" }).spec;
  const down = (name: string) => scale(sized(name), { target: "web", size: "small" });
  // Hetzner and DigitalOcean change CPU and RAM only, so a node can go back to the size it was created with.
  assert.match(down("hetzner-small").warnings.join(" "), /size it was created with/);
  assert.equal(down("digitalocean-small").spec.pools[0]!.size, "small");
  assert.match(down("digitalocean-small").warnings.join(" "), /size it was created with/);
  // Google Cloud keeps the disk apart from the machine type.
  assert.doesNotMatch(down("gcp-ha").warnings.join(" "), /created with|cannot/);
  // Vultr only resizes up.
  const vultr = example("vultr-ha");
  assert.throws(() => scale({ ...vultr, pools: vultr.pools.map((p) => ({ ...p, size: "medium" as const })) }, { target: vultr.pools[0]!.name, size: "small" }), /only resizes up/);
  assert.equal(scale(vultr, { target: vultr.pools[0]!.name, size: "large" }).spec.pools[0]!.size, "large");
  // Resizing up never warns about the way down.
  assert.doesNotMatch(scale(example("hetzner-small"), { target: "web", size: "medium" }).warnings.join(" "), /created with/);
});

test("Hetzner and DigitalOcean machines keep their disk when resized", () => {
  const hetzner = compile(example("hetzner-small")) as any;
  for (const server of Object.values<any>(hetzner.resource.hcloud_server)) assert.equal(server.keep_disk, true);
  const digitalocean = compile(example("digitalocean-small")) as any;
  for (const droplet of Object.values<any>(digitalocean.resource.digitalocean_droplet)) assert.equal(droplet.resize_disk, false);
});

test("diagram shows every node and highlights scaling changes", () => {
  const spec = example("vultr-ha");
  const diagram = toMermaid(spec);
  for (const n of expandNodes(spec)) assert.ok(diagram.includes(n.name), n.name);
  assert.match(diagram, /Vultr scl/);
  const scaled = scale(spec, { target: "web", count: 3 });
  assert.match(toMermaid(scaled.spec, scaled.affected), /web_3\[.*\]:::added/);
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

test("every cluster gets metrics-server so pod autoscaling works from day one", () => {
  const tf = compile(example("hetzner-small")) as any;
  for (const cfg of Object.values<any>(tf.data.talos_machine_configuration)) {
    const patch = JSON.parse(cfg.config_patches[0]);
    assert.equal(patch.machine.kubelet.extraArgs["rotate-server-certificates"], "true");
    assert.ok(patch.cluster.extraManifests.some((u: string) => u.includes("metrics-server/releases/download/v")));
    assert.ok(patch.cluster.extraManifests.some((u: string) => u.includes("kubelet-serving-cert-approver/v")));
  }
});

test("a container that keeps exiting waits at most 30 s between restarts, where Kubernetes allows it", () => {
  const capOf = (spec: ReturnType<typeof example>) =>
    Object.values<any>((compile(spec) as any).data.talos_machine_configuration).map((cfg) => JSON.parse(cfg.config_patches[0]).machine.kubelet.extraConfig?.crashLoopBackOff?.maxContainerRestartPeriod);
  assert.deepEqual(capOf(example("hetzner-small")).filter((v) => v !== "30s"), []);
  // A version pinned before 1.35 would refuse the setting.
  assert.deepEqual(capOf({ ...example("hetzner-small"), kubernetesVersion: "1.34.2" }).filter(Boolean), []);
  assert.ok(capOf({ ...example("hetzner-small"), kubernetesVersion: "1.36.0" }).every((v) => v === "30s"));
});

const tofu = process.env.STARDUST_TOFU ?? "tofu";
let hasTofu = true;
try {
  execFileSync(tofu, ["version"], { stdio: "ignore" });
} catch {
  hasTofu = false;
}

/** OpenTofu loads the provider of each cloud; the AWS one alone took 3.6 s on a laptop and over 5 s, Bun's default, on a runner. */
const TOFU_MS = 60_000;
for (const provider of PROVIDERS) {
  test(`generated configuration passes tofu validate: ${provider}`, { skip: !hasTofu && "OpenTofu not installed", timeout: TOFU_MS }, async () => {
    await engine.validate(allOn(provider, REGION[provider]), tempDir("stardust-"));
  });
}
for (const name of ["hetzner-small", "vultr-ha", "digitalocean-ha", "digitalocean-small", "digitalocean-autoscale", "digitalocean-apps", "gcp-ha", "aws-ha"]) {
  test(`example passes tofu validate: ${name}`, { skip: !hasTofu && "OpenTofu not installed", timeout: TOFU_MS }, async () => {
    await engine.validate(example(name), tempDir("stardust-"));
  });
}

test("Talos config is a single document, so the patches cannot conflict with it", { skip: !hasTofu && "OpenTofu not installed", timeout: TOFU_MS }, async () => {
  const tf = compile(example("digitalocean-small")) as any;
  const dir = tempDir("stardust-talos-");
  const data = tf.data.talos_machine_configuration;
  const apply = tf.resource.talos_machine_configuration_apply;
  for (const [type, node] of [["controlplane", "cp_1"], ["worker", "web_1"]] as const) {
    data[type].cluster_endpoint = "https://192.0.2.1:6443";
    data[type].config_patches.push(...apply[node].config_patches);
  }
  const output = Object.fromEntries(Object.keys(data).map((t) => [t, { value: "$" + "{nonsensitive(data.talos_machine_configuration." + t + ".machine_configuration)}" }]));
  writeFileSync(path.join(dir, "main.tf.json"), JSON.stringify({
    terraform: { required_providers: { talos: tf.terraform.required_providers.talos } },
    resource: { talos_machine_secrets: tf.resource.talos_machine_secrets },
    data: { talos_machine_configuration: data },
    output,
  }));
  await engine.tofu(dir, ["init", "-input=false", "-no-color"]);
  await engine.tofu(dir, ["apply", "-auto-approve", "-input=false", "-no-color"]);
  const out = JSON.parse(await engine.tofu(dir, ["output", "-json"]));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  for (const type of ["controlplane", "worker"]) {
    const text: string = out[type].value;
    assert.doesNotMatch(text, /^kind: /m, type);
    assert.match(text, /advertiseKubernetesNetworks: true/, type);
  }
});

test("the API load balancer on DigitalOcean only lets administrators and nodes in", () => {
  const lbs = (compile(example("digitalocean-ha")) as any).resource.digitalocean_loadbalancer;
  assert.deepEqual(lbs.lb_api.firewall, [{
    allow: ["cidr:203.0.113.7/32", ...["cp_1", "cp_2", "cp_3", "web_1", "web_2"].map((k) => "ip:$" + `{digitalocean_droplet.${k}.ipv4_address}`)],
  }]);
  assert.equal(lbs.lb_web.firewall, undefined, "applications stay public");
});

test("the API load balancer on Vultr only lets administrators and nodes in", () => {
  const lbs = (compile(example("vultr-ha")) as any).resource.vultr_load_balancer;
  const sources = ["203.0.113.7/32", ...["cp_1", "cp_2", "cp_3", "web_1", "web_2"].map((k) => "$" + `{vultr_instance.${k}.main_ip}/32`)];
  assert.deepEqual(lbs.lb_api.firewall_rules, sources.map((source) => ({ port: 6443, ip_type: "v4", source })));
  assert.equal(lbs.lb_web.firewall_rules, undefined, "applications stay public");
});

test("the API load balancer on Google Cloud only lets administrators and nodes in", () => {
  const tf = compile(example("gcp-ha")) as any;
  const policies = tf.resource.google_compute_security_policy;
  assert.deepEqual(Object.keys(policies), ["lb_api"], "applications stay public");
  const ranges = policies.lb_api.rule.map((r: any) => [r.action, r.priority, r.match[0].config[0].src_ip_ranges]);
  assert.deepEqual(ranges, [
    ["allow", 1000, ["203.0.113.7/32", ...["cp_1", "cp_2", "cp_3", "web_1", "web_2"].map((k) => "$" + `{google_compute_address.${k}.address}/32`)]],
    ["deny(403)", 2147483647, ["*"]],
  ]);
  const backends = tf.resource.google_compute_backend_service;
  assert.equal(backends.lb_api_443.security_policy, "$" + "{google_compute_security_policy.lb_api.id}");
  assert.equal(backends.lb_web_443.security_policy, undefined);

  // Google allows 10 ranges per rule.
  const big = example("gcp-ha");
  big.pools[0]!.autoscale = undefined;
  big.pools[0]!.count = 20;
  const rules = (compile(big) as any).resource.google_compute_security_policy.lb_api.rule;
  assert.deepEqual(rules.map((r: any) => r.match[0].config[0].src_ip_ranges.length), [10, 10, 4, 1]);
  assert.equal(new Set(rules.map((r: any) => r.priority)).size, rules.length);
});

test("Google Cloud uses the private network, reserved addresses and a load balancer on 443", () => {
  const tf = compile(example("gcp-ha")) as any;
  assert.deepEqual(tf.provider.google, { region: "us-central1", zone: "us-central1-a" });
  assert.equal((compile({ ...example("gcp-ha"), region: "us-east1" }) as any).provider.google.zone, "us-east1-b", "us-east1 has no zone a");
  assert.equal(tf.resource.google_compute_instance.cp_1.machine_type, "e2-custom-2-4096");
  assert.deepEqual(tf.resource.google_compute_instance.web_1.lifecycle, { ignore_changes: ["attached_disk"] }, "an apply must not detach the volumes the disk driver attached");
  assert.equal(tf.resource.google_compute_instance.cp_1.boot_disk[0].initialize_params[0].image, "talos-v1-14-7");
  assert.equal(tf.resource.google_compute_instance.cp_1.network_interface[0].access_config[0].nat_ip, "${google_compute_address.cp_1.address}");
  assert.equal(tf.resource.google_compute_instance.cp_1.allow_stopping_for_update, true, "a resize must not replace the machine");
  assert.match(tf.output.api_endpoint.value, /google_compute_global_address\.lb_api\.address}:443$/);
  assert.equal(tf.resource.google_compute_firewall.kubespan, undefined, "no WireGuard mesh on a private network");
  for (const cfg of Object.values<any>(tf.data.talos_machine_configuration)) {
    assert.equal(JSON.parse(cfg.config_patches[0]).machine.network, undefined);
  }
  const patch = JSON.parse(tf.resource.talos_machine_configuration_apply.web_1.config_patches[0]);
  assert.deepEqual(patch.machine.certSANs, ["${google_compute_address.web_1.address}"]);
  for (const [name, fw] of Object.entries<any>(tf.resource.google_compute_firewall)) {
    if (name === "talos_api" || name === "kube_api") assert.ok(!fw.source_ranges.includes("0.0.0.0/0"), name);
  }
});

test("cost counts what Google bills apart from the machine", () => {
  const e = estimate(example("gcp-ha"));
  assert.ok(e.lines.some((l) => /public IPv4 address/.test(l.item) && l.quantity === 5));
  assert.ok(e.lines.some((l) => /50 GB disk/.test(l.item) && l.quantity === 5));
  // 5 machines + 5 addresses + 5 disks + 2 load balancers + 1 access policy with 2 rules
  assert.equal(e.totals.USD, Math.round((5 * 42.4 + 5 * 3.65 + 5 * 5 + 2 * 18.25 + 5 + 2 * 1) * 100) / 100);
  assert.equal(e.range!.max, Math.round((e.totals.USD! + 4 * (42.4 + 3.65 + 5)) * 100) / 100);
});

test("DigitalOcean nodes are only created once their firewall is seen to be attached", () => {
  const spec = example("digitalocean-apps");
  const config = compile(spec) as any;
  const check = config.data.digitalocean_firewall.before;
  assert.match(check.lifecycle.postcondition[0].condition, /contains\(self\.tags, "stardust-apps-do"\)/);
  assert.ok(check.depends_on.includes("digitalocean_custom_image.talos"), "as late as possible: the tag is dropped after a while");
  for (const droplet of Object.values<any>(config.resource.digitalocean_droplet)) {
    assert.ok(droplet.depends_on.includes("data.digitalocean_firewall.before"));
  }
});

test("an inbound port opens on every provider, only to the addresses given", () => {
  const withInbound = (provider: Provider) => parseSpec(`
name: t-${provider}
adminCidrs: ["203.0.113.7/32"]
provider: ${provider}
region: ${REGION[provider]}
controlPlane: {}
pools: [{ name: web, count: 2 }]
inbound: [{ port: 30432, note: Replica in another cluster, from: ["198.51.100.4/32", "198.51.100.5/32"] }]
providers: { digitalocean: { sshKeys: ["1"] } }
`);
  for (const provider of PROVIDERS) {
    const tf = compile(withInbound(provider)) as any;
    // AWS calls its firewall rules security group rules.
    const firewalls = JSON.stringify(Object.entries(tf.resource).filter(([type]) => /firewall|security_group/.test(type)));
    assert.match(firewalls, /30432/, provider);
    // Vultr keeps the mask apart, in subnet_size.
    assert.match(firewalls, /198\.51\.100\.4(\/32|","subnet_size":32)/, provider);
    assert.match(firewalls, /198\.51\.100\.5(\/32|","subnet_size":32)/, provider);
  }
  const gcp = compile(withInbound("gcp")) as any;
  assert.deepEqual(gcp.resource.google_compute_firewall.inbound_30432.source_ranges, ["198.51.100.4/32", "198.51.100.5/32"]);
  assert.deepEqual(gcp.resource.google_compute_firewall.inbound_30432.allow, [{ protocol: "tcp", ports: ["30432"] }]);
  // Without it nothing changes for the clusters that exist.
  for (const provider of PROVIDERS) assert.doesNotMatch(JSON.stringify(compile(allOn(provider, REGION[provider]))), /inbound_\d|30432|nodeport-addresses/, provider);
  // Found on DigitalOcean: kube-proxy answered node ports only on the private address.
  const patch = JSON.parse((compile(withInbound("digitalocean")) as any).data.talos_machine_configuration.controlplane.config_patches[0]);
  assert.deepEqual(patch.cluster.proxy, { extraArgs: { "nodeport-addresses": "0.0.0.0/0" } });
});

test("inbound refuses the cluster's own ports and a port twice, and warns when open to all", () => {
  const spec = (inbound: string) => `name: t\nadminCidrs: ["203.0.113.7/32"]\nprovider: hetzner\nregion: nbg1\ncontrolPlane: {}\ninbound: ${inbound}\n`;
  assert.throws(() => parseSpec(spec(`[{ port: 6443, from: ["198.51.100.4/32"] }]`)), /6443 is used by the cluster/);
  assert.throws(() => parseSpec(spec(`[{ port: 30432, from: ["198.51.100.4/32"] }, { port: 30432, from: ["198.51.100.5/32"] }]`)), /listed twice/);
  assert.throws(() => parseSpec(spec(`[{ port: 30432, from: [] }]`)));
  assert.match(lint(parseSpec(spec(`[{ port: 30432, from: ["0.0.0.0/0"] }]`))).map((f) => f.message).join("\n"), /30432 to the whole internet/);
});

test("kube-proxy of a cluster that exists gets the node port addresses once, and keeps the rest of its flags", () => {
  const base = ["/usr/local/bin/kube-proxy", "--cluster-cidr=10.244.0.0/16", "--proxy-mode=nftables"];
  assert.deepEqual(engine.kubeProxyPatch(base), [{ op: "add", path: "/spec/template/spec/containers/0/command/-", value: engine.NODEPORT_ADDRESSES }]);
  assert.equal(engine.kubeProxyPatch([...base, engine.NODEPORT_ADDRESSES]), undefined);
  assert.deepEqual(engine.kubeProxyPatch([...base, "--nodeport-addresses=primary"]), [{ op: "replace", path: "/spec/template/spec/containers/0/command/3", value: engine.NODEPORT_ADDRESSES }]);
});

test("every node flushes an image to the disk when its pull ends", () => {
  const tf = compile(example("digitalocean-small")) as any;
  for (const cfg of Object.values<any>(tf.data.talos_machine_configuration)) {
    const files = JSON.parse(cfg.config_patches[0]).machine.files;
    assert.deepEqual(files.map((f: { path: string; op: string }) => [f.path, f.op]), [["/etc/cri/conf.d/20-customization.part", "create"]]);
    assert.match(files[0].content, /^\[plugins\.'io\.containerd\.cri\.v1\.images'\]\n  image_pull_with_sync_fs = true\n$/);
  }
});

test("on DigitalOcean without sshKeys the cluster makes an SSH key of its own, which its droplets name", () => {
  const own = compile(example("digitalocean-ha")) as any;
  assert.equal(own.resource.tls_private_key.do_ssh.algorithm, "ED25519");
  assert.equal(own.resource.digitalocean_ssh_key.this.name, "stardust-orbit-us");
  assert.deepEqual(own.resource.digitalocean_droplet.cp_1.ssh_keys, ["${digitalocean_ssh_key.this.fingerprint}"]);
  assert.ok(own.terraform.required_providers.tls, "the tls provider makes the key");
  const given = compile(example("digitalocean-small")) as any;
  assert.deepEqual(given.resource.digitalocean_droplet.cp_1.ssh_keys, ["12345678"], "the user's key, when given");
  assert.equal(given.resource.digitalocean_ssh_key, undefined);
  assert.equal(given.terraform.required_providers.tls, undefined);
});
