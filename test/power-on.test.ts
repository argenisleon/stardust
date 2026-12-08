import assert from "node:assert/strict";
import { test } from "node:test";
import { powerOn, previewPowerOn } from "../src/power-on.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

const spec = (provider: string, region: string) => parseSpec(`name: shop\nprovider: ${provider}\nregion: ${region}\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 2 }]`);

/** A provider's API that answers the list from `machines` and records what was asked. */
function fakeApi(list: () => unknown) {
  const asked: string[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${String(url)}${init?.body ? ` ${String(init.body)}` : ""}`);
    if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify(list()), { status: 200 });
    return new Response(JSON.stringify({ action: { status: "in-progress" } }), { status: 201 });
  }) as typeof fetch;
  return { asked, request };
}

test("DigitalOcean: the plan finds the machine that is off by the cluster's tag, and power_on turns on only it", async () => {
  const droplets = [{ id: 1, name: "shop-cp-1", status: "active" }, { id: 2, name: "shop-web-1", status: "off" }, { id: 3, name: "shop-web-2", status: "active" }];
  const api = fakeApi(() => ({ droplets }));
  const deps = { env: { DIGITALOCEAN_TOKEN: "t" }, request: api.request };
  const dir = tempDir();
  const preview = await previewPowerOn(spec("digitalocean", "nyc3"), dir, deps);
  assert.match(preview, /Off in digitalocean: shop-web-1 \(of 3 machine\(s\) of 'shop'\)/);
  assert.ok(api.asked[0]!.includes("tag_name=stardust-shop"));
  const id = /Power-on id: (\w+)/.exec(preview)![1]!;
  assert.match(await powerOn(spec("digitalocean", "nyc3"), dir, id, deps), /turn on shop-web-1/);
  assert.ok(api.asked.some((a) => a === 'POST https://api.digitalocean.com/v2/droplets/2/actions {"type":"power_on"}'), api.asked.join("\n"));
  assert.equal(api.asked.filter((a) => a.startsWith("POST")).length, 1);
  await assert.rejects(powerOn(spec("digitalocean", "nyc3"), dir, id, deps), /not the id of the last power_on_plan/, "an id works once");
});

test("a machine that came back or went off since the plan voids its id", async () => {
  const droplets = [{ id: 2, name: "shop-web-1", status: "off" }];
  const api = fakeApi(() => ({ droplets }));
  const deps = { env: { DIGITALOCEAN_TOKEN: "t" }, request: api.request };
  const dir = tempDir();
  const id = /Power-on id: (\w+)/.exec(await previewPowerOn(spec("digitalocean", "nyc3"), dir, deps))![1]!;
  droplets.push({ id: 3, name: "shop-web-2", status: "off" });
  await assert.rejects(powerOn(spec("digitalocean", "nyc3"), dir, id, deps), /changed since/);
  assert.ok(!api.asked.some((a) => a.startsWith("POST")));
});

test("every machine on says to look at status; Vultr and Hetzner are asked by tag and label", async () => {
  const on = fakeApi(() => ({ instances: [{ id: "a", label: "shop-cp-1", power_status: "running" }] }));
  assert.match(await previewPowerOn(spec("vultr", "ewr"), tempDir(), { env: { VULTR_API_KEY: "k" }, request: on.request }), /Every machine of 'shop' is on \(1\)/);
  assert.ok(on.asked[0]!.includes("/instances?tag=stardust-shop"));
  const h = fakeApi(() => ({ servers: [{ id: 7, name: "shop-web-1", status: "off" }] }));
  const dir = tempDir();
  const id = /Power-on id: (\w+)/.exec(await previewPowerOn(spec("hetzner", "nbg1"), dir, { env: { HCLOUD_TOKEN: "h" }, request: h.request }))![1]!;
  await powerOn(spec("hetzner", "nbg1"), dir, id, { env: { HCLOUD_TOKEN: "h" }, request: h.request });
  assert.ok(h.asked[0]!.includes("label_selector=stardust-cluster%3Dshop"));
  assert.ok(h.asked.includes("POST https://api.hetzner.cloud/v1/servers/7/actions/poweron"));
});

test("without the deploy token it says which one and where to save it", async () => {
  await assert.rejects(previewPowerOn(spec("digitalocean", "nyc3"), tempDir(), { env: {} }), /DIGITALOCEAN_TOKEN is not set: save it with credentials/);
});
