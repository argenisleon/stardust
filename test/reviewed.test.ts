import assert from "node:assert/strict";
import { test } from "node:test";
import { previewAppsChange } from "../src/cluster-changes.js";
import { saveReview, takeReview } from "../src/reviewed.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

test("a change goes ahead only with the id of its last preview, once, fresh, and from the same inputs", async () => {
  const dir = tempDir("stardust-review-");
  let t = 1_000;
  const clock = { now: () => t };
  const id = await saveReview(dir, "apps", ["spec v1", "secrets v1"], clock);
  await assert.rejects(takeReview(dir, "apps", "0123456789abcdef", ["spec v1", "secrets v1"], clock), /not the id of the last apps_plan/);
  await assert.rejects(takeReview(dir, "platform", id, ["spec v1", "secrets v1"], clock), /platform_plan/, "a review of another kind does not count");
  await assert.rejects(takeReview(dir, "apps", id, ["spec v1", "secrets v2"], clock), /that apps_plan was made for changed since/);
  await takeReview(dir, "apps", id, ["spec v1", "secrets v1"], clock);
  await assert.rejects(takeReview(dir, "apps", id, ["spec v1", "secrets v1"], clock), /not the id/, "used once");
  const again = await saveReview(dir, "apps", ["spec v1"], clock);
  t += 16 * 60_000;
  await assert.rejects(takeReview(dir, "apps", again, ["spec v1"], clock), /15 minutes/);
});

test("the apps of a cluster not deployed from here cannot be previewed", async () => {
  const spec = parseSpec(`
name: nowhere-${Date.now()}
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
apps: [{ name: web, image: ghcr.io/acme/web, port: 80 }]`);
  await assert.rejects(previewAppsChange({ spec, specText: "", baseDir: tempDir("stardust-review-") }), /not deployed from here/);
});
