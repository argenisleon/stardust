import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "../src/compile.js";
import { parseSpec } from "../src/spec.js";
import { detachIsos, detachIsosNote } from "../src/vultr-iso.js";

const spec = parseSpec(`
name: shop
provider: vultr
region: ewr
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]`);

/** A Vultr with the servers given; `mounted` have the ISO attached. */
function fakeVultr(servers: { id: string; label: string; mounted: boolean }[]) {
  const calls: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const request = (async (url: string, init?: RequestInit) => {
    const path = url.replace("https://api.vultr.com/v2", "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path.startsWith("/instances?tag=stardust-shop")) return json({ instances: servers.map(({ id, label }) => ({ id, label })) });
    const iso = /^\/instances\/([^/]+)\/iso$/.exec(path);
    if (iso) return json({ iso_status: { state: servers.find((s) => s.id === iso[1])!.mounted ? "isomounted" : "ready" } });
    if (path.endsWith("/iso/detach")) return json({ iso_status: { state: "isounmounting" } }, 202);
    return json({}, 404);
  }) as typeof fetch;
  return { calls, request };
}

test("only the servers of the cluster that still have the Talos ISO get it detached", async () => {
  const v = fakeVultr([{ id: "a", label: "shop-cp-1", mounted: true }, { id: "b", label: "shop-web-1", mounted: false }, { id: "c", label: "shop-web-2", mounted: true }]);
  assert.deepEqual(await detachIsos("shop", "k", v.request), ["shop-cp-1", "shop-web-2"]);
  assert.deepEqual(v.calls.filter((c) => c.startsWith("POST")), ["POST /instances/a/iso/detach", "POST /instances/c/iso/detach"]);
  assert.match(await detachIsosNote("shop", "k", fakeVultr([{ id: "a", label: "shop-cp-1", mounted: true }]).request), /detached the Talos ISO from shop-cp-1; each reboots from its disk/);
  assert.equal(await detachIsosNote("shop", "k", fakeVultr([{ id: "a", label: "shop-cp-1", mounted: false }]).request), "", "nothing to say when none has it");
  assert.equal(await detachIsosNote("shop", undefined, v.request), "");
  const failing = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
  assert.match(await detachIsosNote("shop", "k", failing), /^Warning: could not detach the Talos ISO.*halts in the installer/);
});

test("OpenTofu ignores the ISO detached from a Vultr server, instead of making it again", () => {
  const resources = compile(spec).resource as Record<string, Record<string, { lifecycle?: { ignore_changes?: string[] } }>>;
  for (const [name, inst] of Object.entries(resources.vultr_instance!)) assert.deepEqual(inst.lifecycle?.ignore_changes, ["iso_id"], name);
});
