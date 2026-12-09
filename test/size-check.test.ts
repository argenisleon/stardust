import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import type { Fetch } from "../src/check.js";
import { blocking } from "../src/plan-checks.js";
import { checkMachineSizes } from "../src/size-check.js";
import { parseSpec } from "../src/spec.js";
import { parseWitness } from "../src/witness/spec.js";

const spec = (provider: string, region: string, extra = "") => parseSpec(`
name: shop
provider: ${provider}
region: ${region}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, size: medium }]
${extra}`);

/** Answers by the first route that the URL contains; 404 for anything else. Records what was asked. */
function web(routes: Record<string, { status?: number; body?: unknown }>) {
  const asked: string[] = [];
  const fetchFn: Fetch = async (url, init) => {
    asked.push(`${init?.method ?? "GET"} ${url}`);
    const hit = Object.entries(routes).find(([route]) => url.includes(route))?.[1];
    return new Response(JSON.stringify(hit?.body ?? {}), { status: hit ? (hit.status ?? 200) : 404 });
  };
  return { fetchFn, asked };
}

const doSizes = (smallRegions: string[]) => ({
  "/v2/sizes": {
    body: {
      sizes: [
        { slug: "s-2vcpu-4gb", available: true, regions: smallRegions },
        { slug: "s-4vcpu-8gb", available: true, regions: ["nyc3", "sfo3"] },
        { slug: "s-1vcpu-1gb", available: false, regions: ["nyc3"] },
      ],
    },
  },
});

test("DigitalOcean: a size the region no longer offers fails, naming the size, the region and where it is offered", async () => {
  const env = { DIGITALOCEAN_TOKEN: "t" };
  const [r] = await checkMachineSizes(spec("digitalocean", "nyc3"), env, web(doSizes(["sfo3", "ams3", "zz9"])).fetchFn);
  assert.equal(r!.status, "failed");
  assert.match(r!.detail, /s-2vcpu-4gb \(controlPlane \(small\)\) is not offered in nyc3 now; it is offered in ams3, sfo3, zz9\./);
  assert.match(r!.detail, /Change region/);
  assert.doesNotMatch(r!.detail, /s-4vcpu-8gb/, "the pool's size is offered");
  assert.equal(blocking([r!]).length, 1, "plan stops for it");

  const [ok] = await checkMachineSizes(spec("digitalocean", "nyc3"), env, web(doSizes(["nyc3"])).fetchFn);
  assert.equal(ok!.status, "ok");
});

test("a witness's machine is looked up too, and a size offered nowhere says so", async () => {
  const w = parseWitness("witness: { name: eye, provider: digitalocean, region: nyc3 }\n");
  const [r] = await checkMachineSizes(w, { DIGITALOCEAN_TOKEN: "t" }, web(doSizes(["nyc3"])).fetchFn);
  assert.equal(r!.status, "failed");
  assert.match(r!.detail, /s-1vcpu-1gb \(witness eye\) is not offered in nyc3 now; where else it is offered could not be told\./);
  assert.match(r!.detail, /region of the witness/);
});

test("Vultr: the region's stock decides, and the plan's locations say where else; the key is not sent", async () => {
  const routes = {
    "/regions/mia/availability": { body: { available_plans: ["vc2-4c-8gb"] } },
    "/v2/plans": { body: { plans: [{ id: "vc2-2c-4gb", locations: ["ewr", "fra", "sea"] }] } },
  };
  const { fetchFn, asked } = web(routes);
  const [r] = await checkMachineSizes(spec("vultr", "mia"), { VULTR_API_KEY: "k" }, fetchFn);
  assert.equal(r!.status, "failed");
  assert.match(r!.detail, /vc2-2c-4gb \(controlPlane \(small\)\) is not offered in mia now; it is offered in ewr, fra, sea\./);
  assert.ok(asked.every((a) => a.startsWith("GET https://api.vultr.com/v2/")));
});

test("Hetzner: a server type is offered where a datacenter of the location has it available", async () => {
  const routes = {
    "/v1/server_types": { body: { server_types: [{ id: 1, name: "cx23" }, { id: 2, name: "cx33" }] } },
    "/v1/datacenters": {
      body: {
        datacenters: [
          { location: { name: "nbg1" }, server_types: { available: [2] } },
          { location: { name: "fsn1" }, server_types: { available: [1, 2] } },
        ],
      },
    },
  };
  const [r] = await checkMachineSizes(spec("hetzner", "nbg1"), { HCLOUD_TOKEN: "t" }, web(routes).fetchFn);
  assert.equal(r!.status, "failed");
  assert.match(r!.detail, /cx23 \(controlPlane \(small\)\) is not offered in nbg1 now; it is offered in fsn1\./);
});

test("Google Cloud: a machine type the zone answers 404 for is not offered; the zones of its series are suggested", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = JSON.stringify({ type: "service_account", client_email: "sa@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "p" });
  const routes = {
    "oauth2.googleapis.com/token": { body: { access_token: "a" } },
    "/aggregated/machineTypes": { body: { items: { "zones/us-central1-b": { machineTypes: [{ name: "e2-standard-2" }] }, "zones/asia-east1-a": { warning: {} } } } },
    "/zones/us-central1-a/machineTypes/e2-custom-4-8192": { body: { name: "e2-custom-4-8192" } },
  };
  const { fetchFn, asked } = web(routes);
  const [r] = await checkMachineSizes(spec("gcp", "us-central1"), { GOOGLE_CREDENTIALS: key }, fetchFn);
  assert.equal(r!.status, "failed");
  assert.match(r!.detail, /e2-custom-2-4096 \(controlPlane \(small\)\) is not offered in us-central1-a now; it is offered in us-central1-b\./);
  assert.match(r!.detail, /providers\.gcp\.zone/);
  assert.ok(asked.some((a) => a.includes(encodeURIComponent('name = "e2-standard-2"'))));
});

test("a lookup that cannot be made is a warning plan does not stop for; without the token nothing is asked", async () => {
  const down: Fetch = async () => { throw new Error("getaddrinfo ENOTFOUND api.digitalocean.com"); };
  const [r] = await checkMachineSizes(spec("digitalocean", "nyc3"), { DIGITALOCEAN_TOKEN: "t" }, down);
  assert.equal(r!.status, "warning");
  assert.match(r!.detail, /^Could not check it: getaddrinfo ENOTFOUND/);
  assert.equal(blocking([r!]).length, 0);

  const refused = web({ "/v2/sizes": { status: 403 } });
  assert.equal((await checkMachineSizes(spec("digitalocean", "nyc3"), { DIGITALOCEAN_TOKEN: "t" }, refused.fetchFn))[0]!.status, "warning");

  const none = web({});
  assert.deepEqual(await checkMachineSizes(spec("digitalocean", "nyc3"), {}, none.fetchFn), []);
  assert.equal(none.asked.length, 0);
});
