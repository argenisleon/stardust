import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkFirewalls, ensureFirewalls, firewallApi, type FirewallApi } from "../src/firewalls.js";
import { parseSpec } from "../src/spec.js";

const example = (name: string) => parseSpec(readFileSync(new URL(`../examples/${name}.yaml`, import.meta.url), "utf8"));
const spec = example("digitalocean-canine");
const sleep = async () => {};

/** A DigitalOcean where attaching again makes a firewall apply, as seen in the real test. */
function fake(applied: Record<number, string[]>, opts: { heals?: boolean; tags?: string[]; after?: (check: number, applied: Record<number, string[]>) => void } = {}) {
  const calls: string[] = [];
  let checks = 0;
  const api: FirewallApi = {
    droplets: async () => {
      opts.after?.(++checks, applied);
      return Object.keys(applied).map((id) => ({ id: Number(id), name: `node-${id}` }));
    },
    firewalls: async () => ["base", "peers"].map((k) => ({ id: k, name: `canine-do-${k}`, tags: opts.tags ?? ["stardust-canine-do"] })),
    appliedTo: async (id) => applied[id],
    untag: async (id) => void calls.push(`untag ${id}`),
    tag: async (id) => {
      calls.push(`tag ${id}`);
      if (opts.heals !== false) for (const list of Object.values(applied)) if (!list.includes(id)) list.push(id);
    },
  };
  return { api, calls };
}

test("a firewall that has its tag but does not apply is attached again", async () => {
  const f = fake({ 1: ["peers"], 2: ["peers"] });
  assert.match(await ensureFirewalls(spec, { api: f.api, sleep }), /canine-do-base.*attached again/);
  assert.deepEqual(f.calls, ["untag base", "tag base"]);
});

test("firewalls that apply are not touched, also when they take a moment", async () => {
  const f = fake({ 1: ["base", "peers"] });
  assert.equal(await ensureFirewalls(spec, { api: f.api, sleep }), "");
  const slow = fake({ 1: ["peers"] }, { after: (n, a) => { if (n === 3) a[1].push("base"); } });
  assert.equal(await ensureFirewalls(spec, { api: slow.api, sleep }), "");
  assert.deepEqual([...f.calls, ...slow.calls], []);
});

test("a firewall that stops applying right after is noticed", async () => {
  const f = fake({ 1: ["base", "peers"] }, { after: (n, a) => { if (n === 2) a[1] = ["peers"]; } });
  assert.match(await ensureFirewalls(spec, { api: f.api, sleep }), /attached again/);
});

test("when attaching again does not help, it fails", async () => {
  const f = fake({ 1: ["peers"] }, { heals: false });
  await assert.rejects(checkFirewalls(spec, { api: f.api, sleep }), /node-1.*did not help/);
  assert.equal(f.calls.filter((c) => c.startsWith("tag")).length, 2);
});

test("the only firewall of a node is never taken off", async () => {
  const f = fake({ 1: ["base"], 2: ["peers"] });
  await assert.rejects(ensureFirewalls(spec, { api: f.api, sleep }), /only firewall/);
  assert.deepEqual(f.calls, []);
});

test("firewalls and machines that are not clearly of the cluster are left alone", async () => {
  const shared = fake({ 1: ["peers"] }, { tags: ["stardust-canine-do", "other"] });
  await assert.rejects(ensureFirewalls(spec, { api: shared.api, sleep }), /not of this cluster/);
  const twice = fake({ 1: ["peers"] });
  const api = { ...twice.api, firewalls: async () => [...await twice.api.firewalls(), ...await twice.api.firewalls()] };
  await assert.rejects(ensureFirewalls(spec, { api, sleep }), /found 2/);
  await assert.rejects(ensureFirewalls(spec, { api: fake({}).api, sleep }), /No machine/);
  assert.deepEqual([...shared.calls, ...twice.calls], []);
});

test("a failed request never leaves the firewall without its tag", async () => {
  const f = fake({ 1: ["peers"] });
  let failures = 2;
  const api = {
    ...f.api,
    untag: async () => { throw new Error("timeout"); },
    tag: async (id: string) => { if (failures-- > 0) throw new Error("HTTP 500"); await f.api.tag(id); },
  };
  assert.match(await ensureFirewalls(spec, { api, sleep }), /attached again/);
  const broken = { ...f.api, appliedTo: async () => [], tag: async () => { throw new Error("HTTP 500"); } };
  await assert.rejects(checkFirewalls(spec, { api: broken, sleep }), /could not be attached/);
});

test("not being able to ask is a warning, and other providers are not asked", async () => {
  const api = { ...fake({}).api, droplets: async () => { throw new Error("HTTP 403"); } };
  assert.match(await checkFirewalls(spec, { api, sleep }), /Warning.*403/);
  assert.equal(await checkFirewalls(example("hetzner-small"), { api, sleep }), "");
});

test("the API is asked for the machines of the cluster, page by page", async () => {
  const urls: string[] = [];
  const request = (async (url: string, init: RequestInit) => {
    urls.push(`${init.method} ${url} ${init.body ?? ""}`);
    if (url.includes("/tags")) return new Response(null, { status: 204 });
    const firstPage = url.includes("droplets?") && url.endsWith("&page=1");
    return new Response(JSON.stringify(firstPage ? { droplets: [{ id: 1, name: "a" }], links: { pages: { next: "x" } } } : { droplets: [{ id: 2, name: "b" }], firewalls: null }));
  }) as unknown as typeof fetch;
  const api = firewallApi("demo", { DIGITALOCEAN_TOKEN: "t" }, request);
  assert.deepEqual((await api.droplets()).map((d) => d.id), [1, 2]);
  assert.deepEqual(await api.appliedTo(1), []);
  await api.untag("f");
  assert.match(urls[0], /droplets\?tag_name=stardust-demo&/);
  assert.match(urls.at(-1)!, /^DELETE .*firewalls\/f\/tags \{"tags":\["stardust-demo"\]\}/);
});
