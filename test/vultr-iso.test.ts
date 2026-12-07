import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "../src/compile.js";
import { parseSpec } from "../src/spec.js";
import { detachIsosNote, detachWhenJoined, readyNodes } from "../src/vultr-iso.js";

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
    const detach = /^\/instances\/([^/]+)\/iso\/detach$/.exec(path);
    if (detach) {
      servers.find((s) => s.id === detach[1])!.mounted = false;
      return json({ iso_status: { state: "isounmounting" } }, 202);
    }
    return json({}, 404);
  }) as typeof fetch;
  return { calls, request };
}

const nodeList = (ready: string[], notReady: string[] = []) => JSON.stringify({ items: [
  ...ready.map((name) => ({ metadata: { name }, status: { conditions: [{ type: "Ready", status: "True" }] } })),
  ...notReady.map((name) => ({ metadata: { name }, status: { conditions: [{ type: "Ready", status: "False" }] } })),
] });

test("the Talos ISO is detached only from servers whose node joined: one still installing would be left with an empty disk", async () => {
  assert.deepEqual(readyNodes(nodeList(["shop-cp-1"], ["shop-web-1"])), ["shop-cp-1"]);
  const v = fakeVultr([{ id: "a", label: "shop-cp-1", mounted: true }, { id: "b", label: "shop-web-1", mounted: false }, { id: "c", label: "shop-web-2", mounted: true }]);
  // shop-web-2 is still installing on the first look, and joins on the second.
  let looks = 0;
  const ready = async () => (++looks === 1 ? ["shop-cp-1"] : ["shop-cp-1", "shop-web-2"]);
  const r = await detachWhenJoined("shop", "k", ready, { tries: 3, ms: 1, request: v.request });
  assert.deepEqual(r, { detached: ["shop-cp-1", "shop-web-2"], left: [] });
  assert.deepEqual(v.calls.filter((c) => c.startsWith("POST")), ["POST /instances/a/iso/detach", "POST /instances/c/iso/detach"]);
  const never = await detachWhenJoined("shop", "k", async () => [], { tries: 2, ms: 1, request: fakeVultr([{ id: "a", label: "shop-cp-1", mounted: true }]).request });
  assert.deepEqual(never, { detached: [], left: ["shop-cp-1"] }, "never detached before the node joins");
});

test("apply says what it detached and what it left, and only warns on a failure", async () => {
  const one = fakeVultr([{ id: "a", label: "shop-cp-1", mounted: true }, { id: "c", label: "shop-web-2", mounted: true }]);
  const said = await detachIsosNote("shop", "k", async () => ["shop-cp-1"], { tries: 1, request: one.request });
  assert.match(said, /detached the Talos ISO from shop-cp-1; each reboots from its disk/);
  assert.match(said, /Warning: shop-web-2 had not joined the cluster/);
  assert.equal(await detachIsosNote("shop", "k", async () => [], { tries: 1, request: fakeVultr([{ id: "a", label: "shop-cp-1", mounted: false }]).request }), "", "nothing to say when none has it");
  assert.equal(await detachIsosNote("shop", undefined, async () => []), "");
  const failing = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
  assert.match(await detachIsosNote("shop", "k", async () => [], { tries: 1, request: failing }), /^Warning: could not detach the Talos ISO.*halts in the installer/);
});

test("OpenTofu ignores the ISO detached from a Vultr server, instead of making it again", () => {
  const resources = compile(spec).resource as Record<string, Record<string, { lifecycle?: { ignore_changes?: string[] } }>>;
  for (const [name, inst] of Object.entries(resources.vultr_instance!)) assert.deepEqual(inst.lifecycle?.ignore_changes, ["iso_id"], name);
});
