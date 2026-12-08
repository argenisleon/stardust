import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "../src/compile.js";
import { parseSpec } from "../src/spec.js";
import { detachIsosNote, detachWhenJoined, nodeState } from "../src/vultr-iso.js";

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

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-08T10:00:00Z");
const node = (name: string, ready: boolean, age = HOUR, heartbeat = T0) => ({
  metadata: { name, creationTimestamp: new Date(T0 - age).toISOString() },
  status: { conditions: [{ type: "Ready", status: ready ? "True" : "Unknown", lastHeartbeatTime: new Date(heartbeat).toISOString() }] },
});

/** A cluster whose nodes come back Ready, with a new heartbeat, a look after their ISO is detached. */
function cluster(v: ReturnType<typeof fakeVultr>, names: string[], opts: { neverBack?: string; joinsLater?: string } = {}) {
  let looks = 0;
  let clock = T0;
  const nodes = async () => {
    looks++;
    clock += 60_000;
    const ready: Record<string, number> = {};
    for (const name of names) {
      if (name === opts.joinsLater && looks === 1) continue;
      const detachedAlready = v.calls.some((c) => c.startsWith("POST") && c.includes(`/${name}/iso/detach`));
      if (detachedAlready && name === opts.neverBack) continue;
      ready[name] = detachedAlready ? clock : T0 - HOUR;
    }
    return { ready, halted: [] };
  };
  return { nodes, now: () => clock };
}

test("a NodeList says which nodes are Ready, and which joined long ago and stopped answering", () => {
  const list = JSON.stringify({ items: [node("cp-1", true), node("web-1", false), node("web-2", false, 60_000)] });
  const state = nodeState(list, T0);
  assert.deepEqual(Object.keys(state.ready), ["cp-1"]);
  assert.equal(state.ready["cp-1"], T0);
  assert.deepEqual(state.halted, ["web-1"], "a node that registered a minute ago is still starting, not halted");
});

test("the Talos ISO is detached only from servers whose node joined, one at a time, waiting for each to come back", async () => {
  // Servers are named by their id here, so the fake cluster can tell which was detached.
  const v = fakeVultr([{ id: "shop-cp-1", label: "shop-cp-1", mounted: true }, { id: "shop-web-1", label: "shop-web-1", mounted: false }, { id: "shop-web-2", label: "shop-web-2", mounted: true }]);
  const c = cluster(v, ["shop-cp-1", "shop-web-1", "shop-web-2"], { joinsLater: "shop-web-2" });
  const r = await detachWhenJoined("shop", "k", c.nodes, { tries: 3, ms: 1, request: v.request, now: c.now });
  assert.deepEqual(r, { detached: ["shop-cp-1", "shop-web-2"], left: [] });
  const posts = v.calls.filter((x) => x.startsWith("POST"));
  assert.deepEqual(posts, ["POST /instances/shop-cp-1/iso/detach", "POST /instances/shop-web-2/iso/detach"]);
  const never = await detachWhenJoined("shop", "k", async () => ({ ready: {}, halted: [] }), { tries: 2, ms: 1, request: fakeVultr([{ id: "a", label: "shop-cp-1", mounted: true }]).request });
  assert.deepEqual(never, { detached: [], left: ["shop-cp-1"] }, "never detached before the node joins");
});

test("a node that does not come back stops the rest, and one halted in the installer is rescued", async () => {
  const v = fakeVultr([{ id: "shop-cp-1", label: "shop-cp-1", mounted: true }, { id: "shop-cp-2", label: "shop-cp-2", mounted: true }]);
  const c = cluster(v, ["shop-cp-1", "shop-cp-2"], { neverBack: "shop-cp-1" });
  const r = await detachWhenJoined("shop", "k", c.nodes, { tries: 3, backTries: 3, ms: 1, request: v.request, now: c.now });
  assert.deepEqual(r, { detached: ["shop-cp-1"], left: ["shop-cp-2"], stuck: "shop-cp-1" }, "the second control plane node keeps running");

  // shop-web-1 rebooted into the installer: it joined long ago and does not answer.
  const h = fakeVultr([{ id: "shop-web-1", label: "shop-web-1", mounted: true }]);
  let clock = T0;
  const nodes = async () => {
    clock += 60_000;
    const out = h.calls.some((x) => x.startsWith("POST"));
    return out ? { ready: { "shop-web-1": clock }, halted: [] } : { ready: {}, halted: ["shop-web-1"] };
  };
  assert.deepEqual(await detachWhenJoined("shop", "k", nodes, { tries: 2, ms: 1, request: h.request, now: () => clock }), { detached: ["shop-web-1"], left: [] });
});

test("apply says what it detached and what it left, and only warns on a failure", async () => {
  const one = fakeVultr([{ id: "shop-cp-1", label: "shop-cp-1", mounted: true }, { id: "shop-web-2", label: "shop-web-2", mounted: true }]);
  const c = cluster(one, ["shop-cp-1"]);
  const said = await detachIsosNote("shop", "k", c.nodes, { tries: 1, ms: 1, request: one.request, now: c.now });
  assert.match(said, /detached the Talos ISO from shop-cp-1, one at a time/);
  assert.match(said, /Warning: shop-web-2 had not joined the cluster/);
  const none = async () => ({ ready: {}, halted: [] });
  assert.equal(await detachIsosNote("shop", "k", none, { tries: 1, request: fakeVultr([{ id: "a", label: "shop-cp-1", mounted: false }]).request }), "", "nothing to say when none has it");
  assert.equal(await detachIsosNote("shop", undefined, none), "");
  const failing = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
  assert.match(await detachIsosNote("shop", "k", none, { tries: 1, request: failing }), /^Warning: could not detach the Talos ISO.*halts in the installer/);
  const unreadable = fakeVultr([{ id: "a", label: "shop-cp-1", mounted: true }]);
  const blind = async () => { throw new Error("dial tcp: i/o timeout"); };
  assert.match(await detachIsosNote("shop", "k", blind, { tries: 1, ms: 1, request: unreadable.request }), /had not joined the cluster \(the nodes could not be read: dial tcp: i\/o timeout\)/);
  const stuck = fakeVultr([{ id: "shop-cp-1", label: "shop-cp-1", mounted: true }]);
  const gone = cluster(stuck, ["shop-cp-1"], { neverBack: "shop-cp-1" });
  assert.match(await detachIsosNote("shop", "k", gone.nodes, { tries: 1, backTries: 2, ms: 1, request: stuck.request, now: gone.now }), /shop-cp-1 did not come back[\s\S]*Look at shop-cp-1 in the Vultr panel/);
});

test("OpenTofu ignores the ISO detached from a Vultr server, instead of making it again", () => {
  const resources = compile(spec).resource as Record<string, Record<string, { lifecycle?: { ignore_changes?: string[] } }>>;
  for (const [name, inst] of Object.entries(resources.vultr_instance!)) assert.deepEqual(inst.lifecycle?.ignore_changes, ["iso_id"], name);
});
