import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { expiredRefusal, planExpiry, losesMetrics, machinesChanged, metricsRefusal, offlineRefusal, replaceRefusal } from "../src/apply-guards.js";
import { apply, EngineError } from "../src/engine.js";
import { replaceRetired, TOOK_OVER, TOOK_OVER_AT, type Db } from "../src/rejoin.js";
import { tempDir } from "./tmp.js";

const changes = (c: Partial<Record<"update" | "replace" | "delete", string[]>>) => ({ update: [], replace: [], delete: [], ...c });

test("machines a plan resizes, replaces or deletes are named, on every provider; anything else is not", () => {
  assert.deepEqual(machinesChanged(changes({
    update: ['digitalocean_droplet.web["0"]', "digitalocean_firewall.base"],
    replace: ['hcloud_server.cp["0"]', "vultr_iso_private.talos"],
    delete: ['vultr_instance.web["1"]', 'google_compute_instance.web["2"]', "digitalocean_loadbalancer.web"],
  })), ['digitalocean_droplet.web["0"]', 'hcloud_server.cp["0"]', 'vultr_instance.web["1"]', 'google_compute_instance.web["2"]']);
  assert.deepEqual(machinesChanged(changes({ update: ["digitalocean_firewall.base"] })), []);
});

test("apply refuses a plan that changes running machines, names them and rollout, and goes on when allowed", () => {
  const resize = changes({ update: ['digitalocean_droplet.web["0"]'] });
  assert.match(offlineRefusal(resize, {})!, /Not applied.*digitalocean_droplet\.web\["0"\].*Nothing was changed\.\n.*rollout\.\n.*same plan id and --allow-offline \(allowOffline: true/s);
  assert.equal(offlineRefusal(resize, { offline: true }), undefined);
  // Accepting the loss of databases is another thing: it does not accept this.
  assert.match(offlineRefusal(resize, { replaceDatabases: true })!, /Not applied/);
  assert.equal(offlineRefusal(changes({ update: ["digitalocean_firewall.base"] }), {}), undefined);
});

test("every plan expires: after a day, or an hour when it creates Vultr's image; nothing allows an expired one", () => {
  const planned = Date.parse("2026-12-08T10:00:00Z");
  assert.equal(planExpiry(planned, false), "2026-12-09T10:00:00.000Z");
  assert.equal(planExpiry(planned, true), "2026-12-08T11:00:00.000Z");
  const expires = "2026-12-08T11:00:00.000Z";
  assert.equal(expiredRefusal(expires, Date.parse("2026-12-08T10:59:59Z")), undefined);
  assert.match(expiredRefusal(expires, Date.parse(expires))!, /expired at 2026-12-08T11:00:00\.000Z.*valid for a day.*an hour when it creates the Talos image in Vultr.*Run plan again/);
});

test("the witness refuses a plan that deletes or replaces the volume of the metrics, unless told to", () => {
  const shrink = { replace: ["digitalocean_volume.telemetry"], delete: [] };
  const off = { replace: [], delete: ["digitalocean_volume.telemetry", "digitalocean_volume_attachment.telemetry"] };
  assert.ok(losesMetrics(shrink) && losesMetrics(off));
  assert.match(metricsRefusal(shrink, false)!, /every metric kept on it is lost. Nothing was changed[\s\S]*--delete-metrics \(deleteMetrics: true/);
  assert.equal(metricsRefusal(off, true), undefined);
  assert.equal(metricsRefusal({ replace: ["digitalocean_droplet.witness"], delete: [] }, false), undefined);
});

test("what the refusal of a standby says depends on whether the machines were already changed", () => {
  assert.match(replaceRefusal("a", "b", ["'tienda'"], false), /deletes 'tienda' of 'a', disks included[\s\S]*Nothing was changed.*same plan id and --replace-databases/);
  const after = replaceRefusal("a", "b", ["'tienda'"], true);
  assert.match(after, /plan again and apply that plan with --replace-databases/);
  assert.doesNotMatch(after, /Nothing was changed/);
});

/** A folder with a saved plan and what plan wrote of it. The id is the hash of plan.bin. */
function planned(summary: object): { dir: string; planId: string } {
  const dir = tempDir("guards-");
  writeFileSync(path.join(dir, "plan.bin"), "a saved plan");
  const planId = createHash("sha256").update("a saved plan").digest("hex").slice(0, 16);
  writeFileSync(path.join(dir, "plan-summary.json"), JSON.stringify({ planId, create: [], update: [], replace: [], delete: [], warnings: [], expires: new Date(Date.now() + 60_000).toISOString(), ...summary }));
  return { dir, planId };
}

test("engine.apply refuses before OpenTofu runs: machines changed, or an expired image address", async () => {
  // Neither folder has planned.yaml: reaching past the guards would fail with another error.
  const resize = planned({ update: ['digitalocean_droplet.web["0"]'] });
  await assert.rejects(apply(resize.dir, resize.planId), (err: Error) => err instanceof EngineError && /resizes, replaces or deletes running machines/.test(err.message));
  await assert.rejects(apply(resize.dir, resize.planId, { offline: true }), /planned\.yaml/);
  const old = planned({ create: ["vultr_iso_private.talos"], expires: "2026-12-08T00:00:00.000Z" });
  await assert.rejects(apply(old.dir, old.planId, { offline: true }), /expired at 2026-12-08T00:00:00\.000Z/);
  const fresh = planned({ create: ["vultr_iso_private.talos"], expires: new Date(Date.now() + 60_000).toISOString() });
  await assert.rejects(apply(fresh.dir, fresh.planId), /planned\.yaml/);
  // A summary from before plans expired: the age of the plan file counts, a day.
  const undated = planned({ expires: undefined });
  await assert.rejects(apply(undated.dir, undated.planId), /planned\.yaml/);
  const longAgo = new Date(Date.now() - 25 * 60 * 60_000);
  utimesSync(path.join(undated.dir, "plan.bin"), longAgo, longAgo);
  await assert.rejects(apply(undated.dir, undated.planId), /this plan expired at .*valid for a day/);
});

test("a standby does not delete its databases from before a failover unless told to", async () => {
  const tienda: Db = { name: "tienda", engine: "postgres" };
  const calls: string[] = [];
  const cluster = (notes: Record<string, string>) => async (args: string[]) => {
    calls.push(args.join(" "));
    if (args.join(" ").includes("jsonpath={.spec.replica.enabled}")) return "false";
    return args[0] === "get" ? JSON.stringify({ metadata: { annotations: notes } }) : "";
  };
  const main = { name: "b", run: cluster({ [TOOK_OVER]: "a", [TOOK_OVER_AT]: "2026-12-06T10:00:00.000Z" }) };
  await assert.rejects(replaceRetired("a", cluster({}), main, [tienda], () => {}, false), /'b' took over from 'a'[\s\S]*deletes 'tienda' of 'a'[\s\S]*--replace-databases/);
  assert.ok(!calls.some((c) => /^(patch|delete)/.test(c)), "nothing was deleted");
});
