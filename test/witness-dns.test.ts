import assert from "node:assert/strict";
import { test } from "node:test";
import YAML from "yaml";
import { parseSpec } from "../src/spec.js";
import { copyCertificates } from "../src/standby.js";
import type { Routes } from "../src/traffic/routes.js";
import { delegation, failoverZone, fixedZone, witnessTraffic, type WitnessTarget } from "../src/traffic/witness.js";
import { cloudInit, dnsSetup } from "../src/witness/boot.js";
import { compileWitness } from "../src/witness/compile.js";
import { zoneChanges } from "../src/witness/dns.js";
import { adminKey, parseWitness, witnessSettings } from "../src/witness/spec.js";

const dns = { zone: "apps.example.com", nameserver: "ns-t1.example.com" };
const target = (name: string, ip: string, nameserver = `ns-${name}.example.com`): WitnessTarget => ({
  w: { name, provider: "digitalocean", region: "sfo3", dns: { zone: "apps.example.com", nameserver } },
  file: `${name}.yaml`,
  endpoint: { url: `https://${ip}`, ca: "CA" },
});
const routes: Routes = {
  domains: ["shop.apps.example.com"],
  check: { host: "shop.apps.example.com", path: "/up" },
  paths: { "shop.apps.example.com": "/up" },
  main: { cluster: "a", address: "192.0.2.1" },
  standby: { cluster: "b", address: "192.0.2.2" },
};

test("zoneChanges: creates the zone with a health-checked record, main cluster first", () => {
  const z = failoverZone([target("t1", "203.0.113.9")], routes);
  const change = zoneChanges(z, null) as { method: string; path: string; body: { name: string; nameservers: string[]; rrsets: { name: string; type: string; ttl: number; records: { content: string }[] }[] } };
  assert.deepEqual([change.method, change.path, change.body.name, change.body.nameservers], ["POST", "/zones", "apps.example.com.", ["ns-t1.example.com."]]);
  const [rr] = change.body.rrsets;
  assert.deepEqual([rr!.name, rr!.type, rr!.ttl], ["shop.apps.example.com.", "LUA", 30]);
  assert.equal(rr!.records[0]!.content, `A "ifurlup('https://shop.apps.example.com/up', {{'192.0.2.1'}, {'192.0.2.2'}}, {timeout=5, minimumFailures=2})"`);
});

test("zoneChanges: after a failover the name becomes a plain A, and the LUA record goes away", () => {
  const z = fixedZone([target("t1", "203.0.113.9")], routes.domains, routes.standby);
  const change = zoneChanges(z, [{ name: "apps.example.com.", type: "SOA" }, { name: "apps.example.com.", type: "NS" }, { name: "shop.apps.example.com.", type: "LUA" }, { name: "old.apps.example.com.", type: "A" }]) as { method: string; body: { rrsets: { name: string; type: string; changetype: string; records?: { content: string }[] }[] } };
  assert.equal(change.method, "PATCH");
  const by = (t: string) => change.body.rrsets.filter((r) => r.changetype === t).map((r) => `${r.name} ${r.type}`);
  assert.deepEqual(by("DELETE"), ["shop.apps.example.com. LUA", "old.apps.example.com. A"]);
  assert.deepEqual(by("REPLACE"), ["apps.example.com. NS", "shop.apps.example.com. A"]);
  assert.equal(change.body.rrsets.at(-1)!.records![0]!.content, "192.0.2.2");
});

test("zoneChanges: refuses anything that is not a name, an address or a plain path, so no Lua gets in", () => {
  const base = { zone: "apps.example.com", nameservers: ["ns.example.com"] };
  const failover = (name: string, path: string, ip: string) => ({ ...base, records: [{ name, ttl: 30, failover: { path, groups: [[ip]] } }] });
  assert.throws(() => zoneChanges(failover("shop.apps.example.com", "/up'), os.exit() --", "192.0.2.1"), null), /plain path/);
  assert.throws(() => zoneChanges(failover("shop.apps.example.com", "/up", "192.0.2.1'}}"), null), /IPv4/);
  assert.throws(() => zoneChanges(failover("shop.other.com", "/up", "192.0.2.1"), null), /not in apps.example.com/);
  assert.throws(() => zoneChanges({ ...base, nameservers: ["ns'.example.com"], records: [] }, null), /nameservers/);
});

test("failoverZone: every witness answers the same zone, and every domain is in it", () => {
  assert.throws(() => failoverZone([{ ...target("t1", "203.0.113.9"), w: { name: "t1", provider: "vultr", region: "ewr" } }], routes), /answers no zone/);
  const other = target("t2", "198.51.100.9");
  other.w.dns = { zone: "other.example.com", nameserver: "ns-t2.example.com" };
  assert.throws(() => failoverZone([target("t1", "203.0.113.9"), other], routes), /different zones/);
  assert.throws(() => failoverZone([target("t1", "203.0.113.9")], { ...routes, domains: ["shop.example.com"] }), /not in zone apps.example.com/);
});

test("delegation: the NS and address records to set above the zone, and a warning with one witness", () => {
  const one = delegation([target("t1", "203.0.113.9")]).join("\n");
  assert.match(one, /apps.example.com NS ns-t1.example.com/);
  assert.match(one, /ns-t1.example.com A 203.0.113.9/);
  assert.match(one, /Only one witness/);
  assert.doesNotMatch(delegation([target("t1", "203.0.113.9"), target("t2", "198.51.100.9")]).join("\n"), /Only one witness/);
});

test("witnessTraffic: sends the zone to every witness with the admin key, and goes on when one is down", async () => {
  const sent: { url: string; auth: string; body: unknown }[] = [];
  const request = (async (url: string, init: RequestInit) => {
    if (url.startsWith("https://198.51.100.9")) throw new Error("connect ETIMEDOUT");
    sent.push({ url, auth: (init.headers as Record<string, string>).authorization!, body: JSON.parse(init.body as string) });
    return new Response("ok");
  }) as unknown as typeof fetch;
  const traffic = witnessTraffic([target("t1", "203.0.113.9"), target("t2", "198.51.100.9")], "pw", request);
  const lines = (await traffic.ensure(routes)).join("\n");
  assert.deepEqual(sent.map((s) => s.url), ["https://203.0.113.9/dns"]);
  assert.equal(sent[0]!.auth, `Bearer ${adminKey("pw")}`);
  assert.match(lines, /to 'a', and to 'b' when 'a' does not answer \/up/);
  assert.match(lines, /'t2' \(connect ETIMEDOUT\) did not take the zone/);

  // Higher than any witness holds, and every witness listed, for them to catch up with each other.
  const zone = sent[0]!.body as { serial: number; peers: { url: string }[] };
  assert.ok(zone.serial >= Date.now() - 60_000);
  assert.deepEqual(zone.peers.map((p) => p.url), ["https://203.0.113.9", "https://198.51.100.9"]);

  const down = witnessTraffic([target("t2", "198.51.100.9")], "pw", request);
  await assert.rejects(down.switch(routes.domains, routes.standby, "a"), /No witness took the zone/);
});

test("witnessTraffic: the serial sent is above what any witness holds, even with this clock behind", async () => {
  const ahead = Date.now() + 3_600_000;
  const puts: { serial: number }[] = [];
  const request = (async (url: string, init: RequestInit = {}) => {
    if (init.method !== "PUT") return url.startsWith("https://203.0.113.9") ? Response.json({ serial: ahead }) : new Response("no zone", { status: 404 });
    puts.push(JSON.parse(init.body as string));
    return new Response("ok");
  }) as unknown as typeof fetch;
  await witnessTraffic([target("t1", "203.0.113.9"), target("t2", "198.51.100.9")], "pw", request).switch(routes.domains, routes.standby, "a");
  assert.deepEqual(puts.map((p) => p.serial), [ahead + 1, ahead + 1]);
});

test("copyCertificates: the apps' certificates, from the main cluster, keeping what cert-manager reads", async () => {
  const spec = parseSpec(`name: b\nprovider: digitalocean\nregion: tor1\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 1 }]\nproviders: { digitalocean: { sshKeys: ["1"] } }\napps:\n  - { name: shop, image: ghcr.io/x/shop:1, port: 8080, domain: shop.apps.example.com }\n  - { name: blog, image: ghcr.io/x/blog:1, port: 8080, domain: blog.apps.example.com }`);
  const from = async (args: string[]) => args[2] === "shop-tls"
    ? JSON.stringify({ type: "kubernetes.io/tls", data: { "tls.crt": "Y3J0", "tls.key": "a2V5" }, metadata: { name: "shop-tls", uid: "u", resourceVersion: "9", annotations: { "cert-manager.io/issuer-name": "letsencrypt", "kubectl.kubernetes.io/last-applied-configuration": "{}" } } })
    : "";
  const applied: Record<string, unknown>[] = [];
  const lines = await copyCertificates(spec, from, async (_args, stdin) => (applied.push(JSON.parse(stdin!)), ""));
  assert.equal(applied.length, 1);
  const secret = applied[0] as { data: unknown; metadata: Record<string, unknown> };
  assert.deepEqual(secret.data, { "tls.crt": "Y3J0", "tls.key": "a2V5" });
  assert.deepEqual(secret.metadata.annotations, { "cert-manager.io/issuer-name": "letsencrypt" });
  assert.equal(secret.metadata.uid, undefined);
  assert.match(lines.join("\n"), /blog.apps.example.com: the main cluster has no certificate yet/);
});

test("witness with dns: PowerDNS installed, port 53 open over UDP and TCP, and its keys in the settings", () => {
  const w = parseWitness(`witness: { name: t, provider: hetzner, region: fsn1, dns: { zone: ${dns.zone}, nameserver: ${dns.nameserver} } }`);
  const doc = YAML.parse(cloudInit(w)) as { packages: string[]; runcmd: unknown[] };
  assert.ok(doc.packages.includes("pdns-backend-lmdb"));
  assert.match(JSON.stringify(doc.runcmd), /dns-setup.sh/);
  const setup = dnsSetup(dns);
  assert.match(setup, /enable-lua-records=yes/);
  assert.match(setup, /webserver-address=127.0.0.1/);
  assert.match(setup, /default-soa-content=ns-t1.example.com. hostmaster.apps.example.com./);
  const rules = (compileWitness(w) as { resource: { hcloud_firewall: { this: { rule: { protocol: string; port: string }[] } } } }).resource.hcloud_firewall.this.rule;
  assert.deepEqual(rules.map((r) => `${r.protocol}/${r.port}`), ["tcp/443", "udp/53", "tcp/53"]);
  const env = { STARDUST_BACKUP_PASSWORD: "pw", STARDUST_NTFY_URL: "https://ntfy.sh/x-1" };
  assert.match(witnessSettings(env, w).file, new RegExp(`^ADMIN_KEY='${adminKey("pw")}'$`, "m"));
  assert.doesNotMatch(witnessSettings(env).file, /ADMIN_KEY|PDNS_API_KEY/);
  assert.doesNotMatch(cloudInit(), /pdns/);
});

test("cluster spec: traffic is cloudflare or the witnesses that answer its DNS", () => {
  const spec = (traffic: string) => parseSpec(`name: b\nprovider: digitalocean\nregion: tor1\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 1 }]\nproviders: { digitalocean: { sshKeys: ["1"] } }\nplatform: { storage: true }\nstandby: { of: a.yaml, databases: [tienda], traffic: ${traffic} }\napps: [{ name: shop, image: ghcr.io/x/shop:1, port: 8080, domain: shop.apps.example.com }]`);
  assert.deepEqual(spec("{ witness: [t1.yaml, t2.yaml] }").standby!.traffic, { witness: ["t1.yaml", "t2.yaml"] });
  assert.throws(() => spec("{ witness: [] }"), /traffic/);
});
