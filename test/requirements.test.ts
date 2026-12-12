import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { compile } from "../src/compile.js";
import { formatRequirements, requirements } from "../src/requirements.js";
import { parseSpec } from "../src/spec.js";

const spec = (extra = "", provider = "digitalocean", pools = "[{ name: web, count: 2 }]") => parseSpec(`
name: shop
provider: ${provider}
region: ${{ digitalocean: "nyc3", hetzner: "nbg1", vultr: "ewr", gcp: "us-central1", aws: "us-east-1" }[provider]}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: ${pools}
${extra}`);

const names = (s: ReturnType<typeof spec>) => requirements(s).map((r) => r.name);
const byName = (s: ReturnType<typeof spec>, name: string) => requirements(s).find((r) => r.name === name)!;

test("every resource a spec creates has a permission asked for it", () => {
  // requirements throws for a resource it has no permission for: one added to compile
  // without it would otherwise fail in the middle of an apply.
  for (const f of readdirSync("examples").filter((f) => f.endsWith(".yaml"))) {
    const s = parseSpec(readFileSync(`examples/${f}`, "utf8"));
    assert.ok(requirements(s)[0]!.permissions.length, f);
  }
  for (const provider of ["digitalocean", "hetzner", "vultr", "gcp", "aws"]) {
    assert.doesNotThrow(() => requirements(parseSpec(`
name: big
provider: ${provider}
region: ${{ digitalocean: "nyc3", hetzner: "nbg1", vultr: "ewr", gcp: "us-central1", aws: "us-east-1" }[provider]}
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools: [{ name: web, count: 2, autoscale: { min: 2, max: 3 } }, { name: jobs, count: 1 }]
inbound: [{ port: 5432, from: ["198.51.100.0/24"] }]`)), provider);
  }
});

test("the deploy token never leaves this machine: the autoscaler asks for a token of its own", () => {
  assert.equal(byName(spec(), "DIGITALOCEAN_TOKEN").kept, "local");
  assert.ok(!names(spec()).includes("STARDUST_AUTOSCALER_TOKEN"));
  const auto = spec("", "digitalocean", "[{ name: web, count: 2, autoscale: { min: 2, max: 4 } }]");
  assert.equal(byName(auto, "DIGITALOCEAN_TOKEN").kept, "local");
  const own = byName(auto, "STARDUST_AUTOSCALER_TOKEN");
  assert.equal(own.kept, "cluster");
  assert.ok(own.permissions.includes("droplet: create, read, update, delete"));
  assert.ok(!own.permissions.some((p) => /^(firewall|load_balancer|image): .*(create|delete)/.test(p)), "it cannot create or delete firewalls, load balancers or images");
  // Measured on DigitalOcean: creating a droplet with tags needs tag: create; a new node updates the peers firewall.
  assert.ok(own.permissions.includes("tag: create, read") && own.permissions.includes("firewall: read, update"));
  for (const provider of ["hetzner", "vultr", "gcp"]) {
    const r = byName(spec("", provider, "[{ name: web, count: 2, autoscale: { min: 2, max: 4 } }]"), "STARDUST_AUTOSCALER_TOKEN");
    assert.equal(r.kept, "cluster", provider);
    assert.ok(r.permissions.length && r.note, provider);
  }
});

test("only what the spec creates is asked for", () => {
  const single = byName(spec("", "digitalocean", "[]"), "DIGITALOCEAN_TOKEN").permissions.join(" ");
  const hasLb = Object.keys(compile(spec("", "digitalocean", "[]")).resource).includes("digitalocean_loadbalancer");
  assert.equal(single.includes("load_balancer"), hasLb, "load balancer permissions only with a load balancer");
  assert.ok(single.includes("ssh_key: create, read, delete"), "no SSH keys in the spec: the cluster makes its own");
  assert.ok(byName(spec("providers: { digitalocean: { sshKeys: ['123'] } }"), "DIGITALOCEAN_TOKEN").permissions.includes("ssh_key: read"));
  assert.deepEqual(names(spec()), ["DIGITALOCEAN_TOKEN"], "no platform and no apps: one token");
});

test("volumes need their own token, and databases the backup storage", () => {
  assert.deepEqual(names(spec("platform: { storage: true }")), ["DIGITALOCEAN_TOKEN", "STARDUST_CSI_TOKEN"]);
  const dbs = spec("platform: { storage: true, postgres: [{ name: blog }] }");
  assert.deepEqual(names(dbs).slice(2), ["STARDUST_BACKUP_ENDPOINT", "STARDUST_BACKUP_BUCKET", "STARDUST_BACKUP_ACCESS_KEY", "STARDUST_BACKUP_SECRET_KEY", "STARDUST_BACKUP_PASSWORD", "STARDUST_BACKUP_REGION", "STARDUST_CLOUDFLARE_SETUP_TOKEN", "STARDUST_DO_SPACES_SETUP_TOKEN"]);
  assert.equal(byName(dbs, "STARDUST_CSI_TOKEN").kept, "cluster");
  assert.ok(byName(dbs, "STARDUST_BACKUP_REGION").optional);
});

test("apps ask for the registry token only as optional, and the secrets password when they have secrets files", () => {
  const app = (more = "") => `apps: [{ name: web, image: ghcr.io/acme/web, port: 80${more} }]`;
  assert.deepEqual(names(spec(app())), ["DIGITALOCEAN_TOKEN", "STARDUST_REGISTRY_USER", "STARDUST_REGISTRY_TOKEN"]);
  assert.ok(byName(spec(app()), "STARDUST_REGISTRY_TOKEN").optional);
  const withSecrets = spec(app(", secrets: secrets/web.env"));
  assert.equal(byName(withSecrets, "STARDUST_SECRETS_PASSWORD").kept, "local");
  assert.match(byName(withSecrets, "STARDUST_SECRETS_PASSWORD").purpose, /secrets\/web\.env/);
});

test("on Google Cloud, a deploy without load balancers asks for publicIpAdmin, and one with them for loadBalancerAdmin alone", () => {
  const roles = (pools: string) => byName(spec("", "gcp", pools), "GOOGLE_CREDENTIALS").permissions;
  assert.deepEqual(roles("[{ name: web, count: 2 }]"), ["roles/compute.instanceAdmin.v1", "roles/compute.securityAdmin", "roles/compute.publicIpAdmin"]);
  const withLb = roles("[{ name: web, count: 2, loadBalancer: { ports: [{ listen: 80, target: 30080 }] } }]");
  assert.ok(withLb.includes("roles/compute.loadBalancerAdmin") && !withLb.includes("roles/compute.publicIpAdmin"), withLb.join(", "));
});

test("each provider asks for its own credentials, with how to limit them", () => {
  assert.deepEqual(names(spec("", "hetzner")), ["HCLOUD_TOKEN"]);
  assert.match(byName(spec("", "hetzner"), "HCLOUD_TOKEN").note!, /project only for this cluster/);
  assert.deepEqual(names(spec("", "vultr")), ["VULTR_API_KEY", "STARDUST_VULTR_SETUP_KEY"]);
  assert.match(byName(spec("", "vultr"), "VULTR_API_KEY").note!, /Access Control/);
  assert.deepEqual(names(spec("", "gcp")), ["GOOGLE_CREDENTIALS", "GOOGLE_PROJECT"]);
  assert.equal(byName(spec("", "gcp"), "GOOGLE_PROJECT").secret, false);
});

test("docs/tokens.md lists every DigitalOcean, Vultr, AWS, Cloudflare and witness permission asked for", async () => {
  // The page people read to create their tokens must not fall behind the code.
  const doc = readFileSync("docs/tokens.md", "utf8");
  const big = spec("providers: { digitalocean: { sshKeys: ['1'] } }\nplatform: { storage: true }", "digitalocean", "[{ name: web, count: 2, autoscale: { min: 2, max: 3 } }]");
  const withLb = parseSpec(`
name: big
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools: [{ name: web, count: 2, autoscale: { min: 2, max: 3 } }]`);
  const { witnessRequirements } = await import("../src/requirements.js");
  const telemetry = { disk: 40, retention: 30, alerts: { enabled: true, diskPercent: 85, memoryPercent: 90, restarts: 3 } };
  const witness = (["digitalocean", "vultr", "gcp"] as const).flatMap((provider) => [
    witnessRequirements({ name: "t", provider, region: "x" })[0]!,
    witnessRequirements({ name: "t", provider, region: "x", telemetry })[0]!,
  ]);
  const vultrDisks = requirements(spec("platform: { storage: true }", "vultr"));
  assert.equal(vultrDisks.find((r) => r.name === "STARDUST_CSI_TOKEN")!.create, "https://my.vultr.com/settings/#settingsapi");
  const aws = requirements(parseSpec(readFileSync("examples/aws-ha.yaml", "utf8").replace("    count: 2\n", "    count: 2\n    autoscale: { min: 2, max: 4 }\n") + "platform: { storage: true }\n"));
  for (const r of [...requirements(big), ...requirements(withLb), ...requirements(spec("monitor: cloudflare")), ...vultrDisks, ...witness, ...aws]) {
    for (const p of r.permissions) assert.ok(doc.includes(`\`${p}\``), `${r.name}: ${p} is not in docs/tokens.md`);
  }
});

test("the listing says which are set, never their values", () => {
  const s = spec("platform: { storage: true }");
  const out = formatRequirements(requirements(s), { DIGITALOCEAN_TOKEN: "dop_v1_secretvalue" });
  assert.ok(!out.includes("dop_v1_secretvalue"));
  assert.match(out, /DIGITALOCEAN_TOKEN \[set\]/);
  assert.match(out, /STARDUST_CSI_TOKEN \[missing\] \(kept in the cluster\)/);
  assert.match(out, /Missing: STARDUST_CSI_TOKEN\.$/);
  const app = spec("apps: [{ name: web, image: ghcr.io/acme/web, port: 80 }]");
  assert.match(formatRequirements(requirements(app), { DIGITALOCEAN_TOKEN: "x" }), /Every required credential is set\.$/, "optional ones do not count as missing");
});

test("Cloudflare is asked for only with traffic or monitor on cloudflare, with the permissions of each", async () => {
  assert.ok(!names(spec()).includes("STARDUST_CLOUDFLARE_TOKEN"));
  assert.ok(!names(spec("monitor: { witness: testigo.yaml }")).includes("STARDUST_CLOUDFLARE_TOKEN"));
  const monitor = spec("monitor: cloudflare");
  assert.deepEqual(names(monitor).filter((n) => /CLOUDFLARE|MONITOR/.test(n)), ["STARDUST_CLOUDFLARE_TOKEN", "STARDUST_CLOUDFLARE_ACCOUNT", "STARDUST_MONITOR_FROM", "STARDUST_MONITOR_TO", "STARDUST_CLOUDFLARE_SETUP_TOKEN"]);
  assert.match(byName(monitor, "STARDUST_CLOUDFLARE_TOKEN").permissions.join(";"), /Workers Scripts: Edit/);
  assert.doesNotMatch(byName(monitor, "STARDUST_CLOUDFLARE_TOKEN").permissions.join(";"), /Load Balanc/);
});

test("a witness asks for its provider's token with the reserved address, and the channels of the alerts as optional", async () => {
  const { witnessRequirements } = await import("../src/requirements.js");
  const list = witnessRequirements({ name: "t", provider: "digitalocean", region: "sfo3" });
  assert.match(list[0]!.permissions.join(";"), /reserved_ip: create, read, update, delete/);
  assert.deepEqual(list.filter((r) => !r.optional).map((r) => r.name), ["DIGITALOCEAN_TOKEN", "STARDUST_BACKUP_PASSWORD"]);
  assert.equal(witnessRequirements({ name: "t", provider: "vultr", region: "ewr" })[0]!.name, "VULTR_API_KEY");
});

test("a witness with telemetry on Vultr asks for block storage; on Google Cloud, three roles and the project", async () => {
  const { witnessRequirements } = await import("../src/requirements.js");
  const { actionsFor } = await import("../src/vultr-setup.js");
  const telemetry = { disk: 40, retention: 30, alerts: { enabled: true, diskPercent: 85, memoryPercent: 90, restarts: 3 } };
  assert.ok(!witnessRequirements({ name: "t", provider: "vultr", region: "ewr" })[0]!.permissions.includes("block storage"));
  const vultr = witnessRequirements({ name: "t", provider: "vultr", region: "ewr", telemetry })[0]!;
  assert.ok(vultr.permissions.includes("block storage"));
  // vultr_setup can make that user: every permission has its IAM actions.
  assert.ok(actionsFor(vultr.permissions).includes("storage.block.Create"));
  const gcp = witnessRequirements({ name: "t", provider: "gcp", region: "us-central1", telemetry });
  assert.deepEqual(gcp[0]!.permissions, ["roles/compute.instanceAdmin.v1", "roles/compute.networkAdmin", "roles/compute.securityAdmin"]);
  assert.deepEqual(gcp.filter((r) => !r.optional).map((r) => r.name), ["GOOGLE_CREDENTIALS", "GOOGLE_PROJECT", "STARDUST_BACKUP_PASSWORD"]);
});

test("a standby asks for the main cluster's backup keys, which make its copies, and not for a bucket of its own", () => {
  const b = parseSpec(`
name: shop-b
provider: gcp
region: us-east1
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
platform: { storage: true }
standby: { of: a.yaml, databases: [tienda] }`);
  const names = requirements(b).map((r) => r.name);
  for (const n of ["STARDUST_BACKUP_ENDPOINT", "STARDUST_BACKUP_BUCKET", "STARDUST_BACKUP_ACCESS_KEY", "STARDUST_BACKUP_SECRET_KEY", "STARDUST_BACKUP_PASSWORD"]) assert.ok(names.includes(n), n);
  assert.match(requirements(b).find((r) => r.name === "STARDUST_BACKUP_PASSWORD")!.note!, /same as in the main cluster/);
  assert.ok(!names.includes("STARDUST_CLOUDFLARE_SETUP_TOKEN") && !names.includes("STARDUST_DO_SPACES_SETUP_TOKEN"));
});
