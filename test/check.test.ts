import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { checkCredentials, checkWitnessCredentials, formatChecks, type Fetch } from "../src/check.js";
import { parseSpec } from "../src/spec.js";

const spec = (provider = "digitalocean", extra = "") => parseSpec(`
name: shop
provider: ${provider}
region: ${{ digitalocean: "nyc3", hetzner: "nbg1", vultr: "ewr", gcp: "us-central1" }[provider]}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
${extra}`);

/** A provider that answers each URL with what `answer` says, and records what was asked. */
function provider(answer: (url: string, init?: RequestInit) => { status: number; body?: unknown } | undefined) {
  const asked: string[] = [];
  const fetchFn: Fetch = async (url, init) => {
    asked.push(`${init?.method ?? "GET"} ${url}`);
    const a = answer(url, init) ?? { status: 200, body: {} };
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {}), { status: a.status });
  };
  return { fetchFn, asked };
}

/** DigitalOcean with these scopes readable; everything else answers 403. */
const digitalocean = (readable: string[], valid = true) => provider((url) => {
  if (!valid) return { status: 401 };
  const path = url.replace("https://api.digitalocean.com/v2/", "").split("?")[0]!;
  return { status: readable.includes(path) ? 200 : 403 };
});

const DEPLOY = ["droplets", "firewalls", "tags", "images", "regions", "sizes", "vpcs", "actions", "load_balancers", "account/keys"];

test("a DigitalOcean token is checked only by reading, and says what it lacks or has too much of", async () => {
  const ok = digitalocean(DEPLOY);
  const [good] = await checkCredentials(spec(), { DIGITALOCEAN_TOKEN: "t" }, ok.fetchFn);
  assert.equal(good!.status, "ok");
  assert.ok(ok.asked.every((a) => a.startsWith("GET ")), "only reads");

  const [invalid] = await checkCredentials(spec(), { DIGITALOCEAN_TOKEN: "t" }, digitalocean([], false).fetchFn);
  assert.equal(invalid!.status, "failed");
  assert.match(invalid!.detail, /does not accept this token/);

  const [lacking] = await checkCredentials(spec(), { DIGITALOCEAN_TOKEN: "t" }, digitalocean(DEPLOY.filter((s) => s !== "firewalls")).fetchFn);
  assert.equal(lacking!.status, "failed");
  assert.match(lacking!.detail, /lacks firewall: read/);

  const [full] = await checkCredentials(spec(), { DIGITALOCEAN_TOKEN: "t" }, digitalocean([...DEPLOY, "account", "domains", "databases"]).fetchFn);
  assert.equal(full!.status, "warning");
  assert.match(full!.detail, /can also read domain, database/);
});

test("the volumes token, kept in the cluster, must be its own and read nothing else", async () => {
  const s = spec("digitalocean", "platform: { storage: true }");
  const VOLUMES = ["volumes", "tags", "droplets", "actions", "account"];
  const both = { DIGITALOCEAN_TOKEN: "deploy", STARDUST_CSI_TOKEN: "deploy" };
  const same = (await checkCredentials(s, both, digitalocean([...DEPLOY, ...VOLUMES]).fetchFn)).find((r) => r.name === "STARDUST_CSI_TOKEN")!;
  assert.equal(same.status, "failed");
  assert.match(same.detail, /same as DIGITALOCEAN_TOKEN/);

  const env = { DIGITALOCEAN_TOKEN: "deploy", STARDUST_CSI_TOKEN: "volumes" };
  const tight = (await checkCredentials(s, env, digitalocean([...DEPLOY, ...VOLUMES]).fetchFn)).find((r) => r.name === "STARDUST_CSI_TOKEN")!;
  // The fake gives both tokens the same scopes: the volumes token then reads firewalls it does not need.
  assert.equal(tight.status, "warning");
  assert.match(tight.detail, /can also read .*firewall/);
  const exact = (await checkCredentials(s, env, digitalocean(VOLUMES).fetchFn)).find((r) => r.name === "STARDUST_CSI_TOKEN")!;
  assert.equal(exact.status, "ok");
});

test("Hetzner and Vultr: valid or not, and the Vultr permissions no cluster needs", async () => {
  assert.equal((await checkCredentials(spec("hetzner"), { HCLOUD_TOKEN: "t" }, provider(() => ({ status: 401 })).fetchFn))[0]!.status, "failed");
  assert.equal((await checkCredentials(spec("hetzner"), { HCLOUD_TOKEN: "t" }, provider(() => ({ status: 200, body: { servers: [] } })).fetchFn))[0]!.status, "ok");
  const risky = await checkCredentials(spec("vultr"), { VULTR_API_KEY: "k" }, provider(() => ({ status: 200, body: { account: { acls: ["subscriptions", "billing", "manage_users"] } } })).fetchFn);
  assert.equal(risky[0]!.status, "warning");
  assert.match(risky[0]!.detail, /billing, manage_users/);
  assert.match((await checkCredentials(spec("vultr"), { VULTR_API_KEY: "k" }, provider(() => ({ status: 401 })).fetchFn))[0]!.detail, /Access Control/);
});

test("Vultr: a key limited to what the cluster needs is valid, and a refused address is named", async () => {
  // Seen on 2026-12-07: a user with only the permissions of requirements cannot read the account.
  const limited = provider((url) => (url.endsWith("/account") ? { status: 403, body: { error: "Permission denied. You do not have the required IAM permissions for this action." } } : { status: 200, body: { instances: [] } }));
  const ok = await checkCredentials(spec("vultr"), { VULTR_API_KEY: "k" }, limited.fetchFn);
  assert.equal(ok[0]!.status, "ok");
  assert.match(ok[0]!.detail, /can read instances/);
  assert.deepEqual(limited.asked, ["GET https://api.vultr.com/v2/account", "GET https://api.vultr.com/v2/instances?per_page=1"]);

  const without = await checkCredentials(spec("vultr"), { VULTR_API_KEY: "k" }, provider(() => ({ status: 403 })).fetchFn);
  assert.equal(without[0]!.status, "failed");
  assert.match(without[0]!.detail, /cannot read instances/);

  const elsewhere = await checkCredentials(spec("vultr"), { VULTR_API_KEY: "k" }, provider(() => ({ status: 401, body: { error: "Unauthorized IP address: 203.0.113.9", status: 401 } })).fetchFn);
  assert.match(elsewhere[0]!.detail, /refuses requests from 203\.0\.113\.9: add it to Access Control/);
});

test("Vultr: the key of the volumes is checked against the disks, and must not be the deploy key", async () => {
  const withStorage = spec("vultr", "platform: { storage: true }");
  const disks = provider((url) => (url.endsWith("/account") ? { status: 403 } : { status: 200, body: { blocks: [] } }));
  const results = await checkCredentials(withStorage, { VULTR_API_KEY: "deploy", STARDUST_CSI_TOKEN: "volumes" }, disks.fetchFn);
  const csi = results.find((r) => r.name === "STARDUST_CSI_TOKEN")!;
  assert.equal(csi.status, "ok");
  assert.ok(disks.asked.includes("GET https://api.vultr.com/v2/blocks?per_page=1"));
  const same = await checkCredentials(withStorage, { VULTR_API_KEY: "k", STARDUST_CSI_TOKEN: "k" }, disks.fetchFn);
  assert.match(same.find((r) => r.name === "STARDUST_CSI_TOKEN")!.detail, /same as VULTR_API_KEY/);
});

test("Google Cloud asks Google which of the permissions the spec uses the key has", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = JSON.stringify({ type: "service_account", client_email: "stardust@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "p" });
  let asked: string[] = [];
  const google = (grant: (asked: string[]) => string[]) => provider((url, init) => {
    if (url.includes("oauth2")) return { status: 200, body: { access_token: "at" } };
    asked = JSON.parse(String(init!.body)).permissions;
    return { status: 200, body: { permissions: grant(asked) } };
  });
  const all = await checkCredentials(spec("gcp"), { GOOGLE_CREDENTIALS: key, GOOGLE_PROJECT: "p" }, google((a) => a).fetchFn);
  assert.equal(all[0]!.status, "ok");
  assert.ok(asked.includes("compute.instances.create") && asked.includes("compute.firewalls.create"));
  const some = await checkCredentials(spec("gcp"), { GOOGLE_CREDENTIALS: key, GOOGLE_PROJECT: "p" }, google((a) => a.filter((p) => !p.startsWith("compute.firewalls"))).fetchFn);
  assert.equal(some[0]!.status, "failed");
  assert.match(some[0]!.detail, /lacks compute\.firewalls\.create/);
  const notJson = await checkCredentials(spec("gcp"), { GOOGLE_CREDENTIALS: "{oops", GOOGLE_PROJECT: "p" }, google((a) => a).fetchFn);
  assert.match(notJson[0]!.detail, /not JSON/);
});

test("backups, missing credentials and unreachable providers each get a line, never a value", async () => {
  const s = spec("digitalocean", "platform: { storage: true, postgres: [{ name: blog }] }");
  const env = {
    DIGITALOCEAN_TOKEN: "dop_v1_secret_deploy",
    STARDUST_BACKUP_ENDPOINT: "nyc3.digitaloceanspaces.com", STARDUST_BACKUP_BUCKET: "backups",
    STARDUST_BACKUP_ACCESS_KEY: "AK", STARDUST_BACKUP_SECRET_KEY: "secret_backup_key", STARDUST_BACKUP_PASSWORD: "a long backup password",
  };
  const answers = provider((url) => {
    if (url.includes("digitaloceanspaces")) return { status: 403, body: "<Error><Code>AccessDenied</Code></Error>" };
    return { status: 200 };
  });
  const results = await checkCredentials(s, env, answers.fetchFn);
  const byName = (n: string) => results.find((r) => r.name === n)!;
  assert.equal(byName("STARDUST_BACKUP_ACCESS_KEY").status, "failed");
  assert.equal(byName("STARDUST_CSI_TOKEN").status, "missing");
  const out = formatChecks(results);
  assert.ok(!out.includes("dop_v1_secret_deploy") && !out.includes("secret_backup_key"));
  assert.match(out, /would make the deployment fail/);

  const down: Fetch = async () => { throw new Error("getaddrinfo ENOTFOUND api.digitalocean.com"); };
  const [offline] = await checkCredentials(spec(), { DIGITALOCEAN_TOKEN: "t" }, down);
  assert.equal(offline!.name, "DIGITALOCEAN_TOKEN");
  assert.match(offline!.detail, /Could not check it: getaddrinfo/);
});

test("the autoscaler token must be its own, and read nothing it does not use", async () => {
  const auto = parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, autoscale: { min: 2, max: 4 } }]`);
  const own = (r: Awaited<ReturnType<typeof checkCredentials>>) => r.find((x) => x.name === "STARDUST_AUTOSCALER_TOKEN")!;
  const same = await checkCredentials(auto, { DIGITALOCEAN_TOKEN: "t", STARDUST_AUTOSCALER_TOKEN: "t" }, digitalocean(DEPLOY).fetchFn);
  assert.match(own(same).detail, /same as DIGITALOCEAN_TOKEN/);
  // No load balancer in this spec: reading them is already more than it needs.
  const reads = ["droplets", "firewalls", "tags", "images", "regions", "sizes", "vpcs", "actions", "account/keys"];
  const exact = await checkCredentials(auto, { DIGITALOCEAN_TOKEN: "d", STARDUST_AUTOSCALER_TOKEN: "a" }, digitalocean(reads).fetchFn);
  assert.equal(own(exact).status, "ok");
  const more = await checkCredentials(auto, { DIGITALOCEAN_TOKEN: "d", STARDUST_AUTOSCALER_TOKEN: "a" }, digitalocean([...reads, "volumes", "load_balancers"]).fetchFn);
  assert.equal(own(more).status, "warning", "kept in the cluster: anything it does not use is too much");
  assert.match(own(more).detail, /load_balancer, block_storage/);
});

test("a Cloudflare token is checked active and in its account, only by reading", async () => {
  const env = { STARDUST_CLOUDFLARE_TOKEN: "t", STARDUST_CLOUDFLARE_ACCOUNT: "0123456789abcdef0123456789abcdef", DIGITALOCEAN_TOKEN: "d" };
  const cf = (active: boolean, account: boolean) => provider((url) => {
    if (url.endsWith("/user/tokens/verify")) return { status: active ? 200 : 401, body: { result: { status: active ? "active" : "disabled" } } };
    if (url.includes("/accounts/")) return { status: account ? 200 : 403 };
    return { status: 200 };
  });
  const find = async (f: ReturnType<typeof cf>) => (await checkCredentials(spec("digitalocean", "monitor: cloudflare"), env, f.fetchFn)).find((r) => r.name === "STARDUST_CLOUDFLARE_TOKEN")!;
  const good = cf(true, true);
  assert.equal((await find(good)).status, "ok");
  assert.ok(good.asked.every((a) => a.startsWith("GET ")));
  assert.match((await find(cf(false, true))).detail, /does not accept this token/);
  assert.match((await find(cf(true, false))).detail, /does not reach account/);
  // An account token, as cloudflare_setup creates: /user does not know it, its account does.
  const accountToken = provider((url) => {
    if (url.endsWith("/user/tokens/verify")) return { status: 401, body: { success: false } };
    if (url.endsWith("/tokens/verify")) return { status: 200, body: { result: { status: "active" } } };
    return { status: 200 };
  });
  assert.equal((await find(accountToken)).status, "ok");
});

test("a witness's DigitalOcean token must read reserved addresses", async () => {
  const w = { name: "t", provider: "digitalocean", region: "sfo3" } as const;
  const env = { DIGITALOCEAN_TOKEN: "t", STARDUST_BACKUP_PASSWORD: "p" };
  const reads = ["droplets", "firewalls", "images", "regions", "sizes", "vpcs", "actions"];
  const [lacking] = await checkWitnessCredentials(w, env, digitalocean(reads).fetchFn);
  assert.match(lacking!.detail, /reserved_ip: read/);
  const [good] = await checkWitnessCredentials(w, env, digitalocean([...reads, "reserved_ips"]).fetchFn);
  assert.equal(good!.status, "ok");
  const missing = await checkWitnessCredentials(w, {}, digitalocean(reads).fetchFn);
  assert.deepEqual(missing.map((r) => r.name), ["DIGITALOCEAN_TOKEN", "STARDUST_BACKUP_PASSWORD"]);
});

test("Vultr: a key of the volumes that cannot list the file systems fails, since no disk would be created", async () => {
  const withStorage = spec("vultr", "platform: { storage: true }");
  const noVfs = provider((url) => (url.includes("/account") || url.includes("/vfs") ? { status: 403 } : { status: 200, body: { blocks: [] } }));
  const results = await checkCredentials(withStorage, { VULTR_API_KEY: "deploy", STARDUST_CSI_TOKEN: "volumes" }, noVfs.fetchFn);
  const csi = results.find((r) => r.name === "STARDUST_CSI_TOKEN")!;
  assert.equal(csi.status, "failed");
  assert.match(csi.detail, /cannot list the file systems \(VFS\).*add VFS list and read/);
});

test("Vultr: a key of the volumes allowed only from the nodes is not a failure seen from this computer", async () => {
  const withStorage = spec("vultr", "platform: { storage: true }");
  const fromNodesOnly = provider(() => ({ status: 401, body: { error: "Unauthorized IP address: 203.0.113.9", status: 401 } }));
  const results = await checkCredentials(withStorage, { STARDUST_CSI_TOKEN: "volumes" }, fromNodesOnly.fetchFn);
  const csi = results.find((r) => r.name === "STARDUST_CSI_TOKEN")!;
  assert.equal(csi.status, "ok");
  assert.match(csi.detail, /only from the addresses in its Access Control.*cannot be tried from here/);
});

test("Vultr: the autoscaler's key, allowed only from the control plane, is not a failure seen from this computer", async () => {
  const auto = parseSpec(`
name: shop
provider: vultr
region: ewr
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, autoscale: { min: 2, max: 3 } }]`);
  const fromNodesOnly = provider(() => ({ status: 401, body: { error: "Unauthorized IP address: 203.0.113.9", status: 401 } }));
  const own = (await checkCredentials(auto, { VULTR_API_KEY: "d", STARDUST_AUTOSCALER_TOKEN: "a" }, fromNodesOnly.fetchFn)).find((r) => r.name === "STARDUST_AUTOSCALER_TOKEN")!;
  assert.equal(own.status, "ok");
  assert.match(own.detail, /its control plane uses/);
});

test("Google Cloud: the autoscaler updates the firewall rules, but is not asked to create or delete them", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = (who: string) => JSON.stringify({ type: "service_account", client_email: `${who}@p.iam.gserviceaccount.com`, private_key: privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "p" });
  const lists: string[][] = [];
  const google = provider((url, init) => {
    if (url.includes("oauth2")) return { status: 200, body: { access_token: "at" } };
    const permissions = JSON.parse(String(init!.body)).permissions as string[];
    lists.push(permissions);
    return { status: 200, body: { permissions } };
  });
  const s = spec("gcp");
  s.pools[0]!.autoscale = { min: 2, max: 3 };
  const results = await checkCredentials(s, { GOOGLE_CREDENTIALS: key("deploy"), STARDUST_AUTOSCALER_TOKEN: key("auto"), GOOGLE_PROJECT: "p" }, google.fetchFn);
  assert.equal(results.find((r) => r.name === "STARDUST_AUTOSCALER_TOKEN")!.status, "ok");
  const autoscaler = lists.find((l) => !l.includes("compute.firewalls.create"))!;
  for (const p of ["compute.firewalls.update", "compute.networks.updatePolicy", "compute.addresses.create", "compute.instances.create"]) assert.ok(autoscaler.includes(p), p);
  assert.ok(!autoscaler.includes("compute.firewalls.delete"));
});
