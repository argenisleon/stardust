import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { accessSecret, packAccess, planIdIfReviewed, requireAccessOnRunner, restoreAccess, reviewDifference, reviewedPlan } from "../src/ci.js";
import { closeDoors, doorFirewall, openDoor } from "../src/ci-door.js";
import { deployWorkflow } from "../src/ci-workflow.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

const spec = parseSpec(readFileSync(new URL("../examples/digitalocean-small.yaml", import.meta.url), "utf8"));

function clusterFolder(files: Record<string, string>): string {
  const dir = tempDir();
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
}

test("the access to a cluster goes to Infisical and back as the same files", async () => {
  assert.equal(accessSecret("lq2-do"), "STARDUST_ACCESS_LQ2_DO");
  const from = clusterFolder({ kubeconfig: "apiVersion: v1", "backend.json": '{"backend":"kubernetes"}\n', "applied.yaml": "name: x\n", "main.tf.json": "{}" });
  const env = { [accessSecret(spec.name)]: await packAccess(from) };
  const to = tempDir();
  assert.match((await restoreAccess(spec, to, env))!, /Took the access/);
  assert.equal(readFileSync(path.join(to, "kubeconfig"), "utf8"), "apiVersion: v1");
  assert.equal(readFileSync(path.join(to, "applied.yaml"), "utf8"), "name: x\n");
  assert.throws(() => readFileSync(path.join(to, "main.tf.json")), "only what reaches the cluster");
  assert.equal(await restoreAccess(spec, to, env), undefined, "a folder that has its own access keeps it");
});

test("a cluster whose state is still on disk cannot be shared", async () => {
  await assert.rejects(packAccess(clusterFolder({ kubeconfig: "x" })), /not kept in the cluster yet/);
});

test("on a runner without the access, plan refuses instead of creating the cluster again", async () => {
  await assert.rejects(requireAccessOnRunner(spec, tempDir(), { GITHUB_ACTIONS: "true" }), /Create the cluster from a computer/);
  await requireAccessOnRunner(spec, tempDir(), {}); // a computer creates clusters
  await requireAccessOnRunner(spec, clusterFolder({ "backend.json": "{}" }), { GITHUB_ACTIONS: "true" });
});

test("only the plan that was reviewed is applied", async () => {
  const summary = { planId: "a1", create: ["x.b", "x.a"], update: [], replace: [], delete: ["y"], warnings: [] };
  const dir = clusterFolder({ "plan-summary.json": JSON.stringify(summary), "planned.yaml": "name: a\n" });
  const reviewed = await reviewedPlan(dir);
  const file = path.join(dir, "reviewed.json");
  writeFileSync(file, JSON.stringify(reviewed));
  // Planned again: another id and order, the same changes.
  writeFileSync(path.join(dir, "plan-summary.json"), JSON.stringify({ ...summary, planId: "b2", create: ["x.a", "x.b"] }));
  assert.equal(await planIdIfReviewed(dir, file), "b2");
  assert.match(reviewDifference(reviewed, { ...reviewed, delete: ["y", "z"] })!, /to delete are not the ones reviewed/);
  writeFileSync(path.join(dir, "planned.yaml"), "name: b\n");
  await assert.rejects(planIdIfReviewed(dir, file), /spec changed after it was reviewed/);
});

test("a run opens the cluster's APIs to its own address only, and closes every opening", async () => {
  const fw = doorFirewall(spec, "203.0.113.7", "123") as any;
  assert.equal(fw.name, `${spec.name}-ci-123`);
  assert.deepEqual(fw.tags, [`stardust-${spec.name}`]);
  assert.deepEqual(fw.inbound_rules.map((r: any) => [r.ports, r.sources.addresses]), [["6443", ["203.0.113.7/32"]], ["50000", ["203.0.113.7/32"]]]);
  const calls: string[] = [];
  const request = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url.replace("https://api.digitalocean.com/v2", "")}`);
    const firewalls = [{ id: "1", name: `${spec.name}-ci-9` }, { id: "2", name: `${spec.name}-base` }, { id: "3", name: `${spec.name}-ci-10` }];
    return new Response(JSON.stringify({ firewalls }));
  }) as typeof fetch;
  const env = { DIGITALOCEAN_TOKEN: "t" };
  await openDoor(spec, "203.0.113.7", "11", env, request);
  assert.match(await closeDoors(spec, env, request), /Closed 2/);
  assert.deepEqual(calls, ["POST /firewalls", "GET /firewalls?per_page=200", "DELETE /firewalls/1", "DELETE /firewalls/3"]);
  await assert.rejects(openDoor(spec, "1.2.3.4; rm -rf /", "1", env, request), /not an IP address/);
  await assert.rejects(openDoor({ ...spec, provider: "hetzner" }, "1.2.3.4", "1", env, request), /only does on DigitalOcean/);
});

test("the workflow plans pull requests and pushes, and applies only a reviewed run of the branch", () => {
  const text = deployWorkflow(spec, { specPath: "infra/stardust.yaml", stardustRef: "abc123", branch: "main" });
  const wf = YAML.parse(text);
  assert.deepEqual(wf.on.pull_request.paths, ["infra/stardust.yaml", "infra/secrets/**", `.github/workflows/stardust-${spec.name}.yml`]);
  assert.deepEqual(wf.on.push.branches, ["main"]);
  assert.equal(wf.env.STARDUST_REF, "abc123");
  assert.equal(wf.concurrency["cancel-in-progress"], false);
  assert.equal(wf.jobs.plan.defaults.run["working-directory"], "infra");
  const applySteps: { name?: string; run?: string; if?: string }[] = wf.jobs.apply.steps;
  assert.match(applySteps.at(-2)!.run!, /stardust apply stardust.yaml --reviewed reviewed.json/);
  assert.equal(applySteps.at(-1)!.if, "always()", "the runner's opening is closed even when apply fails");
  assert.match(applySteps[0]!.run!, /head_branch\)" = "main"/);
  assert.equal(wf.jobs.apply.environment, undefined);
  assert.equal(YAML.parse(deployWorkflow(spec, { specPath: "stardust.yaml", stardustRef: "x", environment: "production" })).jobs.apply.environment, "production");
});

test("the workflow names an Infisical environment only when the spec does not", () => {
  const o = { specPath: "prod/stardust.yaml", stardustRef: "abc123" };
  assert.equal(YAML.parse(deployWorkflow(spec, { ...o, infisicalEnvironment: "prod" })).env.STARDUST_INFISICAL_ENV, "prod");
  assert.deepEqual(YAML.parse(deployWorkflow(spec, o)).env, { STARDUST_REF: "abc123" }, "the spec says it, and it travels with the spec");
});
