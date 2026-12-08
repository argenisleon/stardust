import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { groupName, r2Key, runSetup, wanted } from "../src/cloudflare-setup.js";
import { newCredentialsKeeper } from "../src/credentials.js";
import { requirements } from "../src/requirements.js";
import { parseSpec } from "../src/spec.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const spec = (extra: string) => parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
${extra}`);
const both = spec("monitor: cloudflare\nplatform: { storage: true, postgres: [{ name: blog }] }");

test("the setup token is offered, optional, only when the spec uses Cloudflare or backups", () => {
  const names = (s: ReturnType<typeof spec>) => requirements(s).map((r) => r.name);
  assert.ok(!names(spec("")).includes("STARDUST_CLOUDFLARE_SETUP_TOKEN"));
  const setup = requirements(both).find((r) => r.name === "STARDUST_CLOUDFLARE_SETUP_TOKEN")!;
  assert.ok(setup.optional && setup.kept === "local");
  assert.deepEqual(setup.permissions, ["Account: Account API Tokens: Edit", "Account: Workers R2 Storage: Edit"]);
});

test("only what is not set is created", () => {
  const all = wanted(both, {}, ACCOUNT);
  assert.deepEqual(all.tokens.map((t) => t.name), ["stardust-shop", "stardust-shop-backups"]);
  assert.equal(all.bucketName, "stardust-backups");
  assert.ok(all.password && all.sets.includes("STARDUST_BACKUP_SECRET_KEY") && all.sets.includes("STARDUST_CLOUDFLARE_ACCOUNT"));
  const some = wanted(both, { STARDUST_CLOUDFLARE_TOKEN: "x", STARDUST_BACKUP_PASSWORD: "p".repeat(20), STARDUST_BACKUP_BUCKET: "mine" }, ACCOUNT);
  assert.deepEqual(some.tokens.map((t) => t.bucket), ["mine"]);
  assert.ok(!some.password);
  const elsewhere = wanted(both, { STARDUST_BACKUP_ENDPOINT: "nyc3.digitaloceanspaces.com" }, ACCOUNT);
  assert.ok(!elsewhere.bucketName && elsewhere.notes.some((n) => n.includes("digitaloceanspaces")));
  assert.throws(() => wanted(both, { STARDUST_BACKUP_BUCKET: "Bad_Name" }, ACCOUNT), /valid R2 bucket/);
});

test("the dashboard's permissions are Cloudflare's permission groups", () => {
  assert.deepEqual(groupName("Account: Workers Scripts: Edit"), { name: "Workers Scripts Write", zone: false });
  assert.deepEqual(groupName("Zone: Zone: Read"), { name: "Zone Read", zone: true });
  assert.deepEqual(groupName("Account: Load Balancing: Monitors and Pools: Edit"), { name: "Load Balancing: Monitors and Pools Write", zone: false });
});

test("an R2 key is the token's id and the SHA-256 of its value", () => {
  assert.deepEqual(r2Key({ id: "abc", value: "secret" }), { access: "abc", secret: createHash("sha256").update("secret").digest("hex") });
});

test("setup creates the bucket and the tokens, and returns the values to keep", async () => {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const json = (result: unknown, status = 200) => new Response(JSON.stringify({ success: status < 400, result, errors: [] }), { status });
  const request = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("r2.cloudflarestorage.com")) return new Response("<ListBucketResult></ListBucketResult>");
    const p = url.replace("https://api.cloudflare.com/client/v4", "");
    if (p.startsWith("/accounts?")) return json([{ id: ACCOUNT, name: "shop" }]);
    if (p.includes("/r2/buckets/")) return json(null, 404);
    if (p.endsWith("/tokens/permission_groups")) {
      return json(["Workers Scripts Write", "D1 Write", "Email Routing Addresses Read", "Workers R2 Storage Bucket Item Write"].map((name, i) => ({ id: `g${i}`, name, scopes: [] })));
    }
    if (p.includes("/tokens?")) return json([]);
    if (p.endsWith("/tokens") && method === "POST") return json({ id: `id-${calls.length}`, value: `value-${calls.length}` });
    return json({});
  }) as typeof fetch;
  const { values, lines } = await runSetup(both, { STARDUST_CLOUDFLARE_SETUP_TOKEN: "setup" }, request, async () => {});
  assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith(`/accounts/${ACCOUNT}/r2/buckets`)), "creates the bucket");
  const tokens = calls.filter((c) => c.method === "POST" && c.url.endsWith("/tokens"));
  assert.equal(tokens.length, 2);
  const backups = tokens.find((t) => (t.body as { name: string }).name === "stardust-shop-backups")!.body as { policies: { resources: Record<string, unknown>; permission_groups: { id: string }[] }[] };
  assert.deepEqual(Object.keys(backups.policies[0]!.resources), [`com.cloudflare.edge.r2.bucket.${ACCOUNT}_default_stardust-backups`]);
  assert.deepEqual(backups.policies[0]!.permission_groups, [{ id: "g3" }]);
  assert.equal(values.STARDUST_CLOUDFLARE_ACCOUNT, ACCOUNT);
  assert.equal(values.STARDUST_BACKUP_ENDPOINT, `${ACCOUNT}.r2.cloudflarestorage.com`);
  assert.ok(values.STARDUST_CLOUDFLARE_TOKEN?.startsWith("value-"));
  assert.equal(values.STARDUST_BACKUP_SECRET_KEY?.length, 64);
  assert.ok((values.STARDUST_BACKUP_PASSWORD ?? "").length >= 16);
  assert.ok(lines.some((l) => l.includes("reads bucket")));
  assert.ok(!lines.join("\n").includes("value-"), "never says a value");
});

test("nothing is created without a place to keep it", () => {
  assert.throws(() => newCredentialsKeeper(both, "/nowhere-linked", { STARDUST_HOME: "/tmp/x" }), /STARDUST_SECRETS_PASSWORD/);
});
