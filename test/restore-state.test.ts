import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { state } from "../src/engine.js";
import { describeStateRestore } from "../src/operations.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

test("the copy of the state says when it was written and how many resources it lists", async () => {
  const dir = tempDir("stardust-statecopy-");
  assert.equal(await state.backupInfo(dir), undefined);
  writeFileSync(path.join(dir, "state-backup.json"), JSON.stringify({ version: 4, resources: [{}, {}, {}] }));
  const when = new Date("2026-12-01T10:00:00Z");
  utimesSync(path.join(dir, "state-backup.json"), when, when);
  assert.deepEqual(await state.backupInfo(dir), { at: when, resources: 3 });
});

test("without a copy on this computer there is nothing to restore, and it says why", async () => {
  const spec = parseSpec(`
name: nocopy-${Date.now()}
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]`);
  mkdirSync(path.join(process.cwd(), ".stardust"), { recursive: true });
  await assert.rejects(describeStateRestore(spec), /no copy of the state .* written after each apply and rollout/);
});
