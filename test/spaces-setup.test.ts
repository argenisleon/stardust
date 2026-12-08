import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { requirements } from "../src/requirements.js";
import { describeSpacesSetup, planSpacesSetup, runSpacesSetup, spacesRegion } from "../src/spaces-setup.js";
import { parseSpec } from "../src/spec.js";

const spec = (extra: string, provider = "digitalocean", region = "fra1") => parseSpec(`
name: shop
provider: ${provider}
region: ${region}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
${extra}`);
const dbs = spec("platform: { storage: true, postgres: [{ name: blog }] }");
const ENV = { STARDUST_DO_SPACES_SETUP_TOKEN: "setup" };
const dir = () => mkdtempSync(path.join(tmpdir(), "spaces-"));

interface Call { method: string; url: string; body?: { name: string; grants: { bucket: string; permission: string }[] } }

/** DigitalOcean and Spaces, faked: keys are numbered; the bucket answers as `bucket` says. */
function fake(bucket: (n: number) => [number, string] = () => [200, ""]) {
  const calls: Call[] = [];
  let puts = 0;
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (url.includes("digitaloceanspaces.com")) {
      if (method === "PUT") {
        const [status, code] = bucket(puts++);
        return new Response(code ? `<Error><Code>${code}</Code></Error>` : "", { status });
      }
      return new Response("<ListBucketResult></ListBucketResult>");
    }
    if (method === "GET") return Response.json({ keys: [{ name: "stardust-shop-backups", access_key: "OLD" }] });
    if (method === "POST") return Response.json({ key: { name: "k", access_key: `AK${calls.length}`, secret_key: `SK${calls.length}` } }, { status: 201 });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return { calls, request };
}

test("the Spaces setup token is offered, optional, only with databases", () => {
  const names = (s: ReturnType<typeof spec>) => requirements(s).map((r) => r.name);
  assert.ok(!names(spec("")).includes("STARDUST_DO_SPACES_SETUP_TOKEN"));
  const setup = requirements(dbs).find((r) => r.name === "STARDUST_DO_SPACES_SETUP_TOKEN")!;
  assert.ok(setup.optional && setup.kept === "local");
  assert.deepEqual(setup.permissions, ["spaces: read, update", "spaces_key: create, read, update, delete, create credentials"]);
});

test("the bucket goes to the endpoint's region, else the cluster's if Spaces has it, else nyc3", () => {
  assert.equal(spacesRegion(dbs, {}), "fra1");
  assert.equal(spacesRegion(spec("", "digitalocean", "sfo1"), {}), "nyc3");
  assert.equal(spacesRegion(spec("", "vultr", "ams3"), {}), "nyc3", "a Vultr region name says nothing about Spaces");
  assert.equal(spacesRegion(dbs, { STARDUST_BACKUP_ENDPOINT: "sgp1.digitaloceanspaces.com" }), "sgp1");
  assert.match((spacesRegion(dbs, { STARDUST_BACKUP_ENDPOINT: "x.r2.cloudflarestorage.com" }) as { skip: string }).skip, /not to Spaces/);
});

test("the plan keeps the random bucket name, so running it again reuses it", async () => {
  const d = dir();
  const { request } = fake();
  const plan = await planSpacesSetup(dbs, d, ENV, request);
  assert.match(plan.bucket!.name, /^shop-backups-[0-9a-f]{6}$/);
  assert.equal(plan.bucket!.endpoint, "fra1.digitaloceanspaces.com");
  assert.equal((await planSpacesSetup(dbs, d, ENV, request)).bucket!.name, plan.bucket!.name);
  assert.equal(readFileSync(path.join(d, "spaces-bucket"), "utf8"), plan.bucket!.name);
  assert.ok(plan.notes.some((n) => /already exists/.test(n)), "an old key of that name is told");
  assert.match(describeSpacesSetup(dbs, plan).join("\n"), /temporary key/);
  assert.deepEqual((await planSpacesSetup(dbs, d, { ...ENV, STARDUST_BACKUP_ACCESS_KEY: "x" }, request)).sets, [], "a set key is kept");
  assert.equal((await planSpacesSetup(dbs, d, { ...ENV, STARDUST_BACKUP_BUCKET: "mine" }, request)).bucket!.name, "mine");
});

test("creates the bucket with a temporary key, then a key limited to it, and deletes the temporary one", async () => {
  const { calls, request } = fake((n) => (n === 0 ? [403, "InvalidAccessKeyId"] : [200, ""]));
  const { values, lines } = await runSpacesSetup(dbs, dir(), ENV, request, async () => {});
  const keys = calls.filter((c) => c.method === "POST");
  assert.deepEqual(keys.map((k) => k.body!.grants), [[{ bucket: "", permission: "fullaccess" }], [{ bucket: values.STARDUST_BACKUP_BUCKET, permission: "readwrite" }]]);
  assert.equal(calls.filter((c) => c.method === "PUT").length, 2, "a key that does not work yet is tried again");
  const tempKey = `AK${calls.indexOf(keys[0]!) + 1}`;
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith(`/spaces/keys/${tempKey}`)), "the temporary key is deleted");
  assert.equal(values.STARDUST_BACKUP_ENDPOINT, "fra1.digitaloceanspaces.com");
  assert.ok(values.STARDUST_BACKUP_ACCESS_KEY && values.STARDUST_BACKUP_ACCESS_KEY !== tempKey);
  assert.ok((values.STARDUST_BACKUP_PASSWORD ?? "").length >= 16);
  assert.ok(!lines.join("\n").includes("SK"), "never says a secret");
});

test("the temporary key is deleted even when the bucket is someone else's", async () => {
  const { calls, request } = fake(() => [409, "BucketAlreadyExists"]);
  await assert.rejects(runSpacesSetup(dbs, dir(), ENV, request, async () => {}), /another account/);
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 1);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1, "no lasting key is made");
});

test("a bucket of this account already there is used", async () => {
  const { request } = fake(() => [409, "BucketAlreadyOwnedByYou"]);
  const { lines } = await runSpacesSetup(dbs, dir(), ENV, request, async () => {});
  assert.ok(lines.some((l) => /already there/.test(l)));
});
