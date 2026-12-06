import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { destroyReviewed, previewDestroy, type DestroyDeps } from "../src/destroy-plan.js";
import { tempDir } from "./tmp.js";

const SPEC = (storage: boolean) => `
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
${storage ? "platform: { storage: true }" : ""}`;

/** A folder where cluster 'shop' was applied, and the steps of destroy recorded. */
function setup(storage = false, volumes: DestroyDeps["volumes"] = async () => []) {
  const dir = tempDir("stardust-destroy-");
  writeFileSync(path.join(dir, "applied.yaml"), SPEC(storage));
  let clock = 1_000_000;
  const destroyed: unknown[] = [];
  const deps: DestroyDeps = {
    resources: async () => ["digitalocean_droplet.cp_1", "digitalocean_droplet.web_1", "digitalocean_firewall.base", "talos_machine_secrets.this"],
    volumes,
    destroy: async (_dir, choice) => { destroyed.push(choice); return "Destroy complete!"; },
    now: () => clock,
  };
  return { dir, deps, destroyed, later: (ms: number) => { clock += ms; } };
}

test("destroy_plan lists what would be deleted and deletes nothing", async () => {
  const s = setup();
  const { id, text } = await previewDestroy(s.dir, s.deps);
  assert.match(text, /deletes 3 resource\(s\) in the provider/);
  assert.match(text, /and 1 Talos setting/);
  assert.ok(!text.includes("talos_machine_secrets"), "settings are counted, not listed");
  assert.match(text, /digitalocean_firewall\.base/);
  assert.match(text, /no disks/);
  assert.ok(text.includes(id));
  assert.deepEqual(s.destroyed, []);
});

test("destroy only goes ahead with the id of the last destroy_plan, once, while it is fresh", async () => {
  const s = setup();
  await assert.rejects(destroyReviewed(s.dir, "anything", undefined, s.deps), /destroy_plan/, "without a destroy_plan");
  const { id } = await previewDestroy(s.dir, s.deps);
  await assert.rejects(destroyReviewed(s.dir, "0123456789abcdef", undefined, s.deps), /not the id/);
  assert.equal(await destroyReviewed(s.dir, id, undefined, s.deps), "Destroy complete!");
  await assert.rejects(destroyReviewed(s.dir, id, undefined, s.deps), /not the id/, "an id is used once");
  const again = await previewDestroy(s.dir, s.deps);
  s.later(16 * 60_000);
  await assert.rejects(destroyReviewed(s.dir, again.id, undefined, s.deps), /15 minutes/);
  assert.equal(s.destroyed.length, 1);
});

test("the disks are named, with the choice destroy needs, and their choice is passed on", async () => {
  const s = setup(true, async () => [{ id: "v1", name: "pvc-1", size_gigabytes: 10 }]);
  const { id, text } = await previewDestroy(s.dir, s.deps);
  assert.match(text, /1 disk\(s\)/);
  assert.match(text, /volumes: keep .* volumes: delete/s);
  await destroyReviewed(s.dir, id, "delete", s.deps);
  assert.deepEqual(s.destroyed, ["delete"]);
  const unlisted = setup(true, async () => undefined);
  assert.match((await previewDestroy(unlisted.dir, unlisted.deps)).text, /could not be listed/);
});

test("disks are looked for when volumes were installed on a running cluster, though the applied spec lacks storage", async () => {
  const s = setup(false, async () => [{ id: "v1", name: "pvc-1", size_gigabytes: 5 }]);
  const { markStorage } = await import("../src/storage.js");
  await markStorage(s.dir, "shop");
  assert.match((await previewDestroy(s.dir, s.deps)).text, /1 disk\(s\)/);
});

test("when destroy refuses for the disks, it says the choice in the words of the tool", async () => {
  const s = setup();
  s.deps.destroy = async () => { throw new Error("Cluster 'shop' has 1 disk(s). Nothing was destroyed. Add --keep-volumes to keep them, or --delete-volumes to delete them."); };
  const { id } = await previewDestroy(s.dir, s.deps);
  await assert.rejects(destroyReviewed(s.dir, id, undefined, s.deps), /Add volumes: keep to keep them, or volumes: delete .* Run destroy_plan again/);
});

test("a cluster that was never applied from here has nothing to destroy", async () => {
  const s = setup();
  await assert.rejects(previewDestroy(tempDir("stardust-destroy-"), s.deps), /nothing to destroy/);
});
