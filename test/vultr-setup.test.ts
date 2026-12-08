import assert from "node:assert/strict";
import { test } from "node:test";
import { requirements } from "../src/requirements.js";
import { parseSpec } from "../src/spec.js";
import { actionsFor, allowNodes, describeVultrSetup, nodeAddresses, planVultrSetup, roles, runVultrSetup } from "../src/vultr-setup.js";

const spec = parseSpec(`
name: shop
provider: vultr
region: ewr
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, autoscale: { min: 2, max: 3 } }]
platform: { storage: true }`);

test("one user per Vultr key of the spec, with the IAM actions of its permissions", () => {
  assert.deepEqual(roles(spec).map((r) => [r.env, r.user, r.from]), [
    ["VULTR_API_KEY", "stardust-shop", "admin"],
    ["STARDUST_AUTOSCALER_TOKEN", "stardust-shop-autoscaler", "nodes"],
    ["STARDUST_CSI_TOKEN", "stardust-shop-disks", "nodes"],
  ]);
  const disks = actionsFor(roles(spec)[2]!.permissions);
  assert.ok(disks.includes("storage.block.Create") && disks.includes("storage.vfs.List") && !disks.includes("storage.vfs.Create"));
  assert.throws(() => actionsFor(["billing"]), /No Vultr IAM action/);
  assert.ok(requirements(spec).some((r) => r.name === "STARDUST_VULTR_SETUP_KEY" && r.optional));
  assert.deepEqual(roles(parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: []`)), []);
});

/** A fake Vultr with the users given, recording every call. */
function fakeVultr(users: { id: string; name: string; allowed?: string[] }[]) {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const request = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = url.replace("https://api.vultr.com/v2", "");
    calls.push({ method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path.startsWith("/users?")) return json({ users });
    const allow = /^\/users\/([^/]+)\/ip-whitelist$/.exec(path);
    if (allow && method === "GET") {
      const u = users.find((x) => x.id === allow[1]);
      return json({ ip_whitelist: (u?.allowed ?? []).map((c) => ({ subnet: c.split("/")[0], subnet_size: Number(c.split("/")[1]) })) });
    }
    if (path === "/users" && method === "POST") return json({ user: { id: `u-${calls.length}` } }, 201);
    if (path === "/policies" && method === "POST") return json({ policy: { id: `p-${calls.length}` } }, 201);
    if (path.endsWith("/apikeys")) return json({ api_key: { id: "k", api_key: `KEY-${calls.length}` } }, 202);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return { calls, request };
}

test("creates the users, their policies and keys, and allows adminCidrs and the nodes", async () => {
  const v = fakeVultr([]);
  const env = { STARDUST_VULTR_SETUP_KEY: "setup" };
  const nodes = async () => ["198.51.100.1", "198.51.100.2"];
  const plan = await planVultrSetup(spec, env, v.request, nodes);
  assert.match(describeVultrSetup(spec, plan).join("\n"), /Creates the service user stardust-shop-disks/);
  const { values, lines } = await runVultrSetup(spec, env, v.request, nodes);
  assert.deepEqual(Object.keys(values).sort(), ["STARDUST_AUTOSCALER_TOKEN", "STARDUST_CSI_TOKEN", "VULTR_API_KEY"]);
  const created = v.calls.filter((c) => c.method === "POST" && c.path === "/users");
  assert.ok(created.every((c) => c.body?.service_user === true));
  const policies = v.calls.filter((c) => c.path === "/policies");
  const doc = (policies[0]!.body as { policy_document: { Statement: { Action: string[] }[] } }).policy_document;
  assert.ok(doc.Statement[0]!.Action.includes("compute.iso.Create"), "the deploy user uploads the Talos ISO");
  assert.ok(v.calls.some((c) => /^\/policies\/p-\d+\/users\/u-\d+$/.test(c.path)), "attaches each policy to its user");
  const allowed = v.calls.filter((c) => c.method === "POST" && c.path.endsWith("/ip-whitelist")).map((c) => `${c.body!.subnet}/${c.body!.subnet_size}`);
  assert.deepEqual(allowed, ["203.0.113.7/32", "198.51.100.1/32", "198.51.100.2/32", "203.0.113.7/32", "198.51.100.1/32", "198.51.100.2/32"], "the disks user allows the person too: destroy deletes the disks from there");
  assert.ok(!lines.join("\n").includes("KEY-"), "never says a key");
});

test("run again after nodes are replaced: only Access Control changes", async () => {
  const v = fakeVultr([
    { id: "a", name: "stardust-shop", allowed: ["203.0.113.7/32", "192.0.2.9/32"] },
    { id: "b", name: "stardust-shop-autoscaler", allowed: ["198.51.100.1/32"] },
    { id: "c", name: "stardust-shop-disks", allowed: ["198.51.100.1/32"] },
  ]);
  const env = { STARDUST_VULTR_SETUP_KEY: "setup", VULTR_API_KEY: "x", STARDUST_AUTOSCALER_TOKEN: "y", STARDUST_CSI_TOKEN: "z" };
  const { values } = await runVultrSetup(spec, env, v.request, async () => ["198.51.100.3"]);
  assert.deepEqual(values, {});
  assert.ok(!v.calls.some((c) => c.path === "/users" && c.method === "POST"));
  const changes = v.calls.filter((c) => c.path.endsWith("/ip-whitelist") && c.method !== "GET").map((c) => `${c.method} ${c.path.split("/")[2]} ${c.body!.subnet}`);
  assert.deepEqual(changes, ["POST b 198.51.100.3", "DELETE b 198.51.100.1", "POST c 203.0.113.7", "POST c 198.51.100.3", "DELETE c 198.51.100.1"], "the deploy user keeps the other address its person allowed");
});

test("a key the person made is left alone, and an unknown cluster says the nodes come later", async () => {
  const v = fakeVultr([]);
  const plan = await planVultrSetup(spec, { STARDUST_VULTR_SETUP_KEY: "s", VULTR_API_KEY: "mine" }, v.request);
  assert.deepEqual(plan.users.map((u) => u.role.user), ["stardust-shop-autoscaler", "stardust-shop-disks"]);
  assert.ok(plan.notes.some((n) => /not one stardust made/.test(n)) && plan.notes.some((n) => /after apply/.test(n)));
  await assert.rejects(planVultrSetup(spec, {}, v.request), /STARDUST_VULTR_SETUP_KEY/);
});

test("apply allows the control plane nodes, and never creates a user or a key on its own", async () => {
  const v = fakeVultr([{ id: "b", name: "stardust-shop-autoscaler" }]);
  const asked: string[][] = [];
  const kubectl = async (args: string[]) => (asked.push(args), "198.51.100.5");
  const env = { STARDUST_VULTR_SETUP_KEY: "s", VULTR_API_KEY: "x", STARDUST_AUTOSCALER_TOKEN: "y" };
  const lines = await allowNodes(spec, kubectl, env, v.request);
  // The autoscaler and the disk controller run on the control plane: the nodes the autoscaler adds never matter.
  assert.ok(asked[0]!.includes("node-role.kubernetes.io/control-plane"), "only the control plane is read");
  assert.ok(!v.calls.some((c) => c.method === "POST" && (c.path === "/users" || c.path.endsWith("/apikeys"))), "the disks user is missing, but only a plan may create it");
  assert.deepEqual(v.calls.filter((c) => c.method === "POST").map((c) => `${c.path} ${c.body!.subnet}`), ["/users/b/ip-whitelist 198.51.100.5"]);
  assert.match(lines.join("\n"), /stardust-shop-autoscaler: \+198.51.100.5\/32/);
  assert.deepEqual(await allowNodes(spec, kubectl, {}, v.request), [], "without the setup key it does nothing");
  const failing = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
  assert.match((await allowNodes(spec, kubectl, env, failing)).join(), /^Warning: .*vultr-setup/, "a failure warns and never stops apply");
  assert.equal(await nodeAddresses(async () => { throw new Error("no cluster"); }), undefined);
  // A new cluster: the machines are there before the nodes register.
  const fast = { tries: 3, ms: 1 };
  const none = await allowNodes(spec, async () => "", env, fakeVultr([{ id: "b", name: "stardust-shop-autoscaler" }]).request, fast);
  assert.match(none.join(), /^Warning: the nodes have not joined/, "no node read is not 'every node allowed'");
  const ha = parseSpec(`
name: shop
provider: vultr
region: ewr
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools: [{ name: web, count: 2, autoscale: { min: 2, max: 3 } }]
platform: { storage: true }`);
  let tries = 0;
  const late = fakeVultr([{ id: "b", name: "stardust-shop-autoscaler" }]);
  const joining = async () => (++tries < 3 ? "198.51.100.4" : "198.51.100.4 198.51.100.5 198.51.100.6");
  assert.doesNotMatch((await allowNodes(ha, joining, env, late.request, fast)).join("\n"), /Warning/);
  assert.equal(late.calls.filter((c) => c.method === "POST").length, 3, "it waits for the 3 control plane nodes");
  const some = await allowNodes(ha, async () => "198.51.100.4", env, fakeVultr([{ id: "b", name: "stardust-shop-autoscaler" }]).request, fast);
  assert.match(some.join("\n"), /\+198.51.100.4\/32[\s\S]*Warning: 2 of the 3 control plane nodes/);
});

test("a witness on Vultr gets one user with its permissions, allowing the adminCidrs of its spec", async () => {
  const { parseWitness } = await import("../src/witness/spec.js");
  const { witnessRequirements } = await import("../src/requirements.js");
  const w = parseWitness("witness: { name: testigo, provider: vultr, region: ewr, adminCidrs: [\"203.0.113.7/32\"] }");
  assert.deepEqual(roles(w).map((r) => [r.env, r.user, r.from]), [["VULTR_API_KEY", "stardust-witness-testigo", "admin"]]);
  assert.deepEqual(actionsFor(roles(w)[0]!.permissions).filter((a) => a.endsWith(".Create")), ["compute.instance.Create", "network.reservedip.Create", "network.firewall.Create"]);
  assert.ok(witnessRequirements(w).some((r) => r.name === "STARDUST_VULTR_SETUP_KEY" && r.optional));
  const v = fakeVultr([]);
  const env = { STARDUST_VULTR_SETUP_KEY: "setup" };
  const { values } = await runVultrSetup(w, env, v.request);
  assert.ok(values.VULTR_API_KEY?.startsWith("KEY-"));
  assert.deepEqual(v.calls.filter((c) => c.path.endsWith("/ip-whitelist") && c.method === "POST").map((c) => c.body), [{ subnet: "203.0.113.7", subnet_size: 32 }]);
  const bare = parseWitness("witness: { name: testigo, provider: vultr, region: ewr }");
  await assert.rejects(planVultrSetup(bare, env, v.request), /Add adminCidrs to the witness spec/);
  assert.deepEqual(roles(parseWitness("witness: { name: t, provider: hetzner, region: fsn1 }")), []);
});

test("a user that exists gets in its policy what the spec needs now, and keeps what it had", async () => {
  const v = fakeVultr([{ id: "a", name: "stardust-shop", allowed: ["203.0.113.7/32"] }]);
  const policies = [{ id: "p1", name: "stardust-shop", policy_document: { Statement: [{ Action: ["compute.instance.Read", "billing.Read"] }] } }];
  const request = (async (url: string, init?: RequestInit) =>
    String(url).includes("/policies?") ? new Response(JSON.stringify({ policies })) : v.request(url, init)) as typeof fetch;
  const env = { STARDUST_VULTR_SETUP_KEY: "s", VULTR_API_KEY: "x", STARDUST_AUTOSCALER_TOKEN: "y", STARDUST_CSI_TOKEN: "z" };
  const plan = await planVultrSetup(spec, env, request);
  const deploy = plan.users.find((u) => u.role.user === "stardust-shop")!;
  assert.ok(deploy.policy!.gains.includes("firewall groups"), deploy.policy!.gains.join());
  assert.match(describeVultrSetup(spec, plan).join("\n"), /stardust-shop: kept; its policy gains [^\n]*firewall/);
  await runVultrSetup(spec, env, request);
  const put = v.calls.find((c) => c.method === "PUT" && c.path === "/policies/p1")!;
  const actions = (put.body!.policy_document as { Statement: { Action: string[] }[] }).Statement[0]!.Action;
  assert.ok(actions.includes("network.firewall.Create") && actions.includes("billing.Read"), "what the person added by hand stays");
  const quiet = fakeVultr([{ id: "a", name: "stardust-shop", allowed: ["203.0.113.7/32"] }]);
  const again = (async (url: string, init?: RequestInit) =>
    String(url).includes("/policies?") ? new Response(JSON.stringify({ policies })) : quiet.request(url, init)) as typeof fetch;
  await allowNodes(spec, async () => "198.51.100.4", env, again, { tries: 1, ms: 1 });
  assert.ok(!quiet.calls.some((c) => c.method === "PUT"), "apply never changes a policy on its own: only a plan the person saw");
});
