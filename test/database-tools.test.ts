import assert from "node:assert/strict";
import { test } from "node:test";
import { backupNow, listBackups, previewRestore, restore } from "../src/database-tools.js";
import { parseSpec } from "../src/spec.js";

const spec = parseSpec(`
name: never-deployed-${Date.now()}
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]`);

const BACKUP_VARS = ["STARDUST_BACKUP_ENDPOINT", "STARDUST_BACKUP_BUCKET", "STARDUST_BACKUP_ACCESS_KEY", "STARDUST_BACKUP_SECRET_KEY", "STARDUST_BACKUP_PASSWORD", "STARDUST_BACKUP_REGION"];

test("listing copies needs the backup storage, and says how to give it", async () => {
  const saved = Object.fromEntries(BACKUP_VARS.map((k) => [k, process.env[k]]));
  for (const k of BACKUP_VARS) delete process.env[k];
  try {
    await assert.rejects(listBackups(spec, "postgres"), /STARDUST_BACKUP_ variables with credentials/);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  }
});

test("a cluster not deployed from here can neither be backed up nor restored into", async () => {
  await assert.rejects(backupNow(spec, "mysql", "shop"), /not deployed from here/);
  await assert.rejects(previewRestore(spec, { engine: "postgres", name: "shop2", from: "shop" }), /not deployed from here/);
  await assert.rejects(restore(spec, { engine: "postgres", name: "shop2", from: "shop" }, "0123456789abcdef"), /not deployed from here/);
});
