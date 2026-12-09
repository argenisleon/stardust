import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkDrift, describeDrift, driftOf } from "../src/drift.js";
import { tempDir } from "./tmp.js";

const SPEC = `
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]`;

const shown = {
  resource_drift: [
    { address: "digitalocean_firewall.base", mode: "managed", change: { actions: ["update"], before: { name: "shop", inbound_rule: [{ port_range: "443" }], tags: ["a"] }, after: { name: "shop", inbound_rule: [{ port_range: "443" }, { port_range: "22" }], tags: ["a"] } } },
    { address: "digitalocean_droplet.web_2", mode: "managed", change: { actions: ["delete"], before: { name: "shop-web-2" }, after: null } },
    { address: "data.digitalocean_image.talos", mode: "data", change: { actions: ["update"], before: { id: 1 }, after: { id: 2 } } },
  ],
};

test("driftOf: what changed and which attributes, what is gone, and no data sources", () => {
  assert.deepEqual(driftOf(shown), [
    { address: "digitalocean_firewall.base", kind: "changed", fields: ["inbound_rule"] },
    { address: "digitalocean_droplet.web_2", kind: "deleted", fields: [] },
  ]);
  assert.deepEqual(driftOf({}), []);
});

test("describeDrift: one line per resource, and what to do; or that nothing changed", () => {
  const text = describeDrift("shop", driftOf(shown));
  assert.match(text, /2 resource\(s\) of cluster 'shop' changed outside stardust/);
  assert.match(text, /digitalocean_firewall\.base: changed \(inbound_rule\)/);
  assert.match(text, /digitalocean_droplet\.web_2: deleted outside stardust/);
  assert.match(text, /Nothing was changed\. If the change was on purpose, put it in the spec/);
  assert.match(describeDrift("shop", []), /Nothing of cluster 'shop' changed outside stardust/);
});

test("checkDrift: a refresh-only plan without the lock, its file removed, and only for a cluster deployed from here", async () => {
  const dir = tempDir("stardust-drift-");
  const calls: string[][] = [];
  const tofu = async (_dir: string, args: string[]) => {
    calls.push(args);
    if (args[0] === "plan") writeFileSync(path.join(dir, "drift.bin"), "");
    return args[0] === "show" ? JSON.stringify(shown) : "";
  };
  await assert.rejects(checkDrift(dir, { tofu }), /no cluster with that name deployed from here/);
  writeFileSync(path.join(dir, "applied.yaml"), SPEC);
  writeFileSync(path.join(dir, "main.tf.json"), "{}");
  const text = await checkDrift(dir, { tofu });
  assert.match(text, /web_2: deleted/);
  const plan = calls.find((a) => a[0] === "plan")!;
  assert.ok(plan.includes("-refresh-only") && plan.includes("-lock=false"), plan.join(" "));
  assert.ok(!calls.some((a) => a[0] === "apply"));
  assert.equal(existsSync(path.join(dir, "drift.bin")), false);
});
