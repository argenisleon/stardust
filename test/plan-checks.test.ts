import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckResult, Fetch } from "../src/check.js";
import type { Probe } from "../src/preflight.js";
import { blocking, checkBeforePlan, costLines, credentialsVerdict } from "../src/plan-checks.js";
import { parseSpec } from "../src/spec.js";

const spec = parseSpec(`
name: shop
provider: hetzner
region: fsn1
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]`);

const r = (name: string, status: CheckResult["status"], detail = "d"): CheckResult => ({ name, status, detail });
// With the server type of the spec offered in its location.
const answers = (status: number): Fetch => async () => new Response(JSON.stringify({ servers: [], images: [{ id: 1 }], server_types: [{ id: 1, name: "cx23" }], datacenters: [{ location: { name: "fsn1" }, server_types: { available: [1] } }] }), { status });
// The programs plan runs are taken as installed: these tests are about the credentials.
const installed: Probe = async () => {};

test("what stops a plan: a credential not set, refused or without a permission; not a warning, nor a check that could not be made", () => {
  const results = [r("A", "ok"), r("B", "warning"), r("C", "failed", "It lacks firewall:create."), r("D", "missing"), r("E", "failed", "Could not check it: fetch failed")];
  assert.deepEqual(blocking(results).map((x) => x.name), ["C", "D"]);
  const stopped = credentialsVerdict(results);
  assert.match(stopped.refusal!, /^Not planned: 2 of what check tries would make apply fail[\s\S]*C: failed\. It lacks firewall:create\.\nD: missing[\s\S]*--skip-check \(skipCheck: true/);
  const went = credentialsVerdict([r("A", "ok"), r("B", "warning", "Valid, but more than needed."), r("E", "failed", "Could not check it: fetch failed")]);
  assert.equal(went.refusal, undefined);
  assert.deepEqual(went.lines, ["Checked: 3 tried, none would make apply fail.", "B: warning. Valid, but more than needed.", "E: not tried. Could not check it: fetch failed"]);
});

test("plan tries the credentials itself: a refused token stops it, a missing one too, and skipping says so", async () => {
  assert.deepEqual(await checkBeforePlan(spec, false, { HCLOUD_TOKEN: "t" }, answers(200), installed), ["Checked: 5 tried, none would make apply fail."]);
  await assert.rejects(checkBeforePlan(spec, false, { HCLOUD_TOKEN: "t" }, answers(401), installed), /Not planned: 1 of what check tries would make apply fail[\s\S]*HCLOUD_TOKEN: failed\. Hetzner does not accept this token/);
  await assert.rejects(checkBeforePlan(spec, false, {}, answers(200), installed), /HCLOUD_TOKEN: missing/);
  // Skipped: nothing is asked of the provider.
  const never: Fetch = async () => assert.fail("the provider was asked");
  assert.match((await checkBeforePlan(spec, true, {}, never))[0]!, /nothing tried \(skip-check\)/);
});

test("the plan carries the monthly cost of the cluster", () => {
  const lines = costLines(spec);
  assert.equal(lines[0], "Monthly cost of this cluster once applied:");
  assert.match(lines[1]!, /Estimated total: \d+\.\d\d EUR per month/);
});
