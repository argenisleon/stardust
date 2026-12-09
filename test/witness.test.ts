import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import YAML from "yaml";
import { checkManifests, CHECK_SCRIPT, pingKey } from "../src/monitor/check.js";
import { monitorFor } from "../src/monitor/index.js";
import { parseSpec } from "../src/spec.js";
import { cloudInit, WITNESS_BUN } from "../src/witness/boot.js";
import { compileWitness, witnessCost } from "../src/witness/compile.js";
import { parseWitness, witnessSettings } from "../src/witness/spec.js";
import { tempDir } from "./tmp.js";

const env = {
  STARDUST_BACKUP_PASSWORD: "pw",
  STARDUST_MONITOR_FROM: "stardust@alertas.example.com",
  STARDUST_MONITOR_TO: "ops@example.com",
  STARDUST_SMTP_URL: "smtps://AKIA:s%2Fecret@email-smtp.us-east-1.amazonaws.com:465",
};

test("parseWitness: name, one of four providers, and a region; nothing else", () => {
  assert.deepEqual(parseWitness("witness: { name: testigo, provider: hetzner, region: fsn1 }"), { name: "testigo", provider: "hetzner", region: "fsn1" });
  assert.throws(() => parseWitness("witness: { name: t, provider: azure, region: eastus }"), /witness.provider/);
  assert.throws(() => parseWitness("witness: { name: t, provider: vultr, region: ewr, size: large }"), /size/);
});

test("witnessSettings: the clusters' key, and the channels of the alerts", () => {
  const { file, channels } = witnessSettings(env);
  assert.match(file, new RegExp(`^PING_KEY='${pingKey("pw")}'$`, "m"));
  assert.match(file, /^SMTP_URL='smtps:\/\/AKIA:s%2Fecret@/m);
  assert.deepEqual(channels, ["email from stardust@alertas.example.com to ops@example.com through email-smtp.us-east-1.amazonaws.com"]);

  const ntfyOnly = witnessSettings({ STARDUST_BACKUP_PASSWORD: "pw", STARDUST_NTFY_URL: "https://ntfy.sh/stardust-x1" });
  assert.match(ntfyOnly.file, /^NTFY_URL='https:\/\/ntfy.sh\/stardust-x1'$/m);
  assert.doesNotMatch(ntfyOnly.file, /SMTP_URL/);

  assert.throws(() => witnessSettings({ STARDUST_BACKUP_PASSWORD: "pw" }), /somewhere to send the alerts/);
  assert.throws(() => witnessSettings({ ...env, STARDUST_BACKUP_PASSWORD: "" }), /STARDUST_BACKUP_PASSWORD/);
  assert.throws(() => witnessSettings({ ...env, STARDUST_SMTP_URL: "smtp://a:b@host:587" }), /smtps:\/\//);
  assert.throws(() => witnessSettings({ ...env, STARDUST_MONITOR_TO: "" }), /STARDUST_MONITOR_TO/);
  assert.throws(() => witnessSettings({ ...env, STARDUST_SMTP_URL: "smtps://a:it's@host:465" }), /quote/);
  assert.throws(() => witnessSettings({ STARDUST_BACKUP_PASSWORD: "pw", STARDUST_NTFY_URL: "http://ntfy.sh/x" }), /topic/);
});

test("cloudInit: Bun checked against its digest, the server, and its secrets from OpenTofu only", () => {
  const text = cloudInit();
  assert.ok(text.startsWith("#cloud-config\n"));
  const doc = YAML.parse(text) as { write_files: { path: string; permissions: string; encoding: string; content: string }[]; runcmd: unknown[] };
  const files = Object.fromEntries(doc.write_files.map((f) => [f.path, f]));
  assert.equal(files["/etc/stardust-witness/env"]!.content, "${base64encode(var.settings)}");
  assert.equal(files["/etc/stardust-witness/tls.key"]!.permissions, "0600");
  // The server is big: gzipped, which cloud-init undoes.
  assert.equal(files["/opt/stardust-witness/server.js"]!.encoding, "gz+b64");
  const server = gunzipSync(Buffer.from(files["/opt/stardust-witness/server.js"]!.content, "base64")).toString();
  assert.match(server, /function decide\(/);
  const unit = Buffer.from(files["/etc/systemd/system/stardust-witness.service"]!.content, "base64").toString();
  assert.match(unit, /DynamicUser=yes/);
  assert.match(unit, /LoadCredential=tls.key:/);
  assert.match(JSON.stringify(doc.runcmd), new RegExp(`${WITNESS_BUN.sha256}  /tmp/bun.zip' \\| sha256sum -c -`));
});

test("compileWitness: one machine open on 443 only, a fixed address, and a certificate for it", () => {
  for (const [provider, region] of [["hetzner", "fsn1"], ["vultr", "ewr"], ["digitalocean", "tor1"]] as const) {
    const tf = compileWitness({ name: "t", provider, region }) as { resource: Record<string, Record<string, Record<string, unknown>>>; output: Record<string, { value: string }>; variable: Record<string, { sensitive: boolean }> };
    const text = JSON.stringify(tf);
    assert.ok(tf.variable.settings!.sensitive);
    assert.doesNotMatch(text, /PING_KEY|SMTP_URL/, "no setting is written to the file");
    const cert = tf.resource.tls_self_signed_cert!.this!;
    assert.deepEqual(cert.ip_addresses, [tf.output.url!.value.replace("https://", "")]);
    assert.equal(tf.output.ca!.value, "${tls_self_signed_cert.this.cert_pem}");
    const ports = [...text.matchAll(/"port(?:_range)?":"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(ports.includes("443"));
    // Outbound on DigitalOcean is all ports; inbound is 443 only on every provider.
    assert.deepEqual(ports.filter((p) => p !== "1-65535"), ["443"], provider);
  }
  // A tag on DigitalOcean would need tag: create, and stay in the account after the witness is removed.
  const droplet = (compileWitness({ name: "t", provider: "digitalocean", region: "tor1" }) as { resource: { digitalocean_droplet: { this: Record<string, unknown> } } }).resource.digitalocean_droplet.this;
  assert.equal(droplet.tags, undefined);
});

test("witnessCost: the machine and its address, in the provider's currency", () => {
  const cost = witnessCost({ name: "t", provider: "digitalocean", region: "tor1" });
  assert.deepEqual([cost.monthly, cost.currency], [6, "USD"]);
});

test("cluster spec: monitor is cloudflare or the path to a witness spec", () => {
  const base = `name: here\nprovider: digitalocean\nregion: tor1\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 2 }]\nproviders: { digitalocean: { sshKeys: ["1"] } }\n`;
  assert.deepEqual(parseSpec(`${base}monitor: { witness: testigo.yaml }`).monitor, { witness: "testigo.yaml" });
  assert.equal(parseSpec(`${base}monitor: cloudflare`).monitor, "cloudflare");
  assert.throws(() => parseSpec(`${base}monitor: { witness: /etc/testigo.yaml }`), /path from the folder/);
});

test("monitorFor: the witness of the spec, read from the folder of the cluster's spec", async () => {
  const dir = tempDir("witness-spec-");
  writeFileSync(path.join(dir, "testigo.yaml"), "witness: { name: testigo, provider: vultr, region: ewr }\n");
  const monitor = await monitorFor({ witness: "testigo.yaml" }, { baseDir: dir });
  assert.match(monitor.plan().join(" "), /witness 'testigo' \(vultr ewr\)/);
});

test("check job: trusts the witness's certificate, and only when there is one", () => {
  const items = checkManifests("here", { url: "https://203.0.113.9", ca: "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----" }, "k") as { kind: string; stringData?: { ca: string } }[];
  assert.match(items.find((i) => i.kind === "Secret")!.stringData!.ca, /BEGIN CERTIFICATE/);
  const envs = JSON.stringify(items.find((i) => i.kind === "CronJob"));
  assert.match(envs, /"name":"CA","valueFrom":\{"secretKeyRef":\{"name":"stardust-monitor","key":"ca","optional":true\}\}/);
  assert.match(CHECK_SCRIPT, /trust="--cacert \/tmp\/monitor-ca.pem"/);
  assert.match(CHECK_SCRIPT, /curl \$trust -fsS/);
  const [plain] = checkManifests("here", { url: "https://m.example.workers.dev" }, "k") as { stringData: Record<string, string> }[];
  assert.equal(plain!.stringData.ca, undefined);
});
