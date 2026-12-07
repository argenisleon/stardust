import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
import { test } from "node:test";
import { AUTOSCALER, autoscalerManifests, hasAutoscaling } from "../src/autoscaler.js";
import { compile } from "../src/compile.js";
import { estimate, formatEstimate } from "../src/cost.js";
import { autoscalerStatus, EngineError, stopAutoscaler } from "../src/engine.js";
import { toMermaid } from "../src/diagram.js";
import { planRollout, type Step } from "../src/rollout.js";
import { scale } from "../src/scale.js";
import { expandNodes, membersFromState, parseSpec } from "../src/spec.js";

const yaml = (pool: string, extra = "") => `
name: demo
provider: hetzner
region: nbg1
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools:
  - ${pool}
${extra}`;
const auto = (size = "small", bounds = "{ min: 2, max: 6 }", count = 2) => parseSpec(yaml(`{ name: web, count: ${count}, size: ${size}, autoscale: ${bounds} }`));

test("autoscale bounds are validated", () => {
  assert.ok(hasAutoscaling(auto()));
  assert.throws(() => auto("small", "{ min: 4, max: 2 }"), /min must not be greater than max/);
  assert.throws(() => auto("small", "{ min: 3, max: 6 }", 2), /count must be between autoscale.min \(3\) and autoscale.max \(6\)/);
  assert.throws(() => auto("small", "{ min: 0, max: 6 }"), /autoscale.min/, "a pool keeps at least one node for the autoscaler to model new ones on");
});

test("an autoscaled pool has the nodes the autoscaler left it with", () => {
  const spec = auto();
  const names = (members?: Record<string, number[]>) => expandNodes(spec, members).filter((n) => n.group === "web").map((n) => n.name);
  assert.deepEqual(names(), ["demo-web-1", "demo-web-2"], "before the first deployment it starts at count");
  assert.deepEqual(names({ web: [4, 1, 3] }), ["demo-web-1", "demo-web-3", "demo-web-4"]);
  // An apply cut short after web-1 (Vultr out of a size for a moment): the next plan creates the rest of min.
  assert.deepEqual(names({ web: [1] }), ["demo-web-1", "demo-web-2"]);
  assert.deepEqual(names({ web: [3] }), ["demo-web-1", "demo-web-3"]);
  assert.deepEqual(
    membersFromState(spec, ["hcloud_server.cp_1", "hcloud_server.web_1", "hcloud_server.web_3", "hcloud_firewall.base", "talos_machine_configuration_apply.web_3", ""]),
    { web: [1, 3] },
  );
  const fixed = parseSpec(yaml("{ name: web, count: 2 }"));
  assert.deepEqual(expandNodes(fixed, { web: [5] }).filter((n) => n.group === "web").length, 2, "fixed pools ignore membership");
});

test("every node tells Kubernetes which machine it is", () => {
  const tf = compile(auto()) as any;
  const patch = JSON.parse(tf.resource.talos_machine_configuration_apply.web_2.config_patches[0]);
  assert.equal(patch.machine.kubelet.extraArgs["provider-id"], "stardust://demo/demo-web-2");
});

test("cost and diagram show the autoscaling range", () => {
  const e = estimate(auto());
  assert.deepEqual(e.range, { min: e.totals.EUR, max: Math.round((e.totals.EUR! + 4 * 5.99) * 100) / 100, currency: "EUR" });
  assert.match(formatEstimate(e), /between .* and .* EUR per month, depending on load/);
  assert.match(toMermaid(auto()), /Pool web · autoscales 2–6/);
  assert.equal(estimate(parseSpec(yaml("{ name: web, count: 2 }"))).range, undefined);
});

test("the node count of an autoscaled pool is not set by hand", () => {
  assert.throws(() => scale(auto(), { target: "web", count: 4 }), /is autoscaled/);
  assert.equal(scale(auto(), { target: "web", size: "large" }).spec.pools[0]!.size, "large");
});

const brief = (steps: Step[]) =>
  steps.map((s) => (s.kind === "apply" ? `apply[${s.nodes.filter((n) => n.group === "web").map((n) => `${n.name.split("-").pop()}${n.size[0]}`).join(" ")}]` : `${s.kind}:${s.node.replace("demo-", "")}`));

test("rollout resizes the nodes an autoscaled pool actually has", () => {
  const plan = planRollout(auto(), auto("medium"), {}, { web: [1, 3, 4] });
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(brief(plan.steps), [
    "apply[1s 3s 4s 5m]", "waitReady:web-5",
    "drain:web-1", "apply[1m 3s 4s 5m]", "waitReady:web-1", "uncordon:web-1",
    "drain:web-3", "apply[1m 3m 4s 5m]", "waitReady:web-3", "uncordon:web-3",
    "drain:web-4", "apply[1m 3m 4m 5m]", "waitReady:web-4", "uncordon:web-4",
    "drain:web-5", "apply[1m 3m 4m]", "forget:web-5",
    "apply[1m 3m 4m]",
  ]);
});

test("rollout leaves the node count to the autoscaler, within the new bounds", () => {
  const same = planRollout(auto(), auto(), {}, { web: [1, 2, 3, 4] });
  assert.deepEqual(brief(same.steps), ["apply[1s 2s 3s 4s]"], "nodes the autoscaler added are kept");

  const tighter = planRollout(auto(), auto("small", "{ min: 2, max: 3 }"), {}, { web: [1, 2, 4, 6] });
  assert.deepEqual(brief(tighter.steps), ["drain:web-6", "apply[1s 2s 4s]", "forget:web-6", "apply[1s 2s 4s]"]);

  const higher = planRollout(auto(), auto("small", "{ min: 4, max: 6 }", 4), {}, { web: [1, 3] });
  assert.deepEqual(brief(higher.steps).slice(0, 3), ["apply[1s 3s 4s 5s]", "waitReady:web-4", "waitReady:web-5"]);
});

test("turning autoscaling off needs gap-free numbering", () => {
  const fixed = parseSpec(yaml("{ name: web, count: 2 }"));
  assert.match(planRollout(auto(), fixed, {}, { web: [1, 3] }).blockers.join(" "), /gaps in its node numbering/);
  assert.deepEqual(planRollout(auto(), fixed, {}, { web: [1, 2] }).blockers, []);
});

test("the startup probe reaches an agent that only listens on the loopback address", async () => {
  const deployment = autoscalerManifests(auto(), {}).find((m) => m.kind === "Deployment") as any;
  const probe = deployment.spec.template.spec.initContainers[0].startupProbe;
  assert.equal(probe.tcpSocket, undefined, "the kubelet would connect to the pod address");
  const run = (command: string[]) =>
    new Promise<number>((resolve) => execFile(process.execPath, command.slice(1), (err) => resolve(err ? 1 : 0)));
  const [host, port] = AUTOSCALER.address.split(":") as [string, string];
  const script: string = probe.exec.command[2];
  assert.ok(script.includes(port) && script.includes(host));
  const server = createTcpServer((socket) => socket.on("error", () => {})).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const free = (server.address() as { port: number }).port;
  const command = ["bun", "-e", script.replace(port, String(free))];
  assert.equal(await run(command), 0, "ready while the agent listens");
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await run(command), 1, "not ready otherwise");
});

test("destroy stops the autoscaler first, and nothing is deleted if it cannot", async () => {
  const fail = (on: string, message: string) => async (args: string[]) => { if (args[0] === on) throw new EngineError(message); };
  const calls: string[] = [];
  assert.equal(await stopAutoscaler(true, async (args) => void calls.push(args[0]!)), true);
  assert.deepEqual(calls, ["scale", "wait"], "waits for a change in flight to finish");
  const missing = fail("scale", 'kubectl scale failed: Error from server (NotFound): deployments.apps "stardust-autoscaler" not found');
  assert.equal(await stopAutoscaler(true, missing), false);
  await assert.rejects(stopAutoscaler(true, fail("scale", "connection refused")), /nothing was deleted .*restore-state/);
  assert.equal(await stopAutoscaler(false, fail("scale", "connection refused")), false, "a cluster that is gone does not block the deletion");
  for (const inCluster of [true, false]) await assert.rejects(stopAutoscaler(inCluster, fail("wait", "timed out")), /still finishing a change/);
});

test("autoscaling is only reported as running once it has started", async () => {
  const calls: string[][] = [];
  const ok = await autoscalerStatus("web (2–4)", async (args) => void calls.push(args));
  assert.equal(ok, "Node autoscaling is running in the cluster for: web (2–4).");
  assert.deepEqual(calls.map((c) => c.slice(0, 3)), [["rollout", "status", `deployment/${AUTOSCALER.name}`]]);
  const bad = await autoscalerStatus("web (2–4)", async () => { throw new EngineError("kubectl failed:\nerror: timed out waiting for the condition\n"); });
  assert.match(bad, /^Warning: .*did not start \(error: timed out waiting for the condition\).*describe pod/);
});

test("the in-cluster manifests carry the spec, the token and both programs", () => {
  const items = autoscalerManifests(auto(), { HCLOUD_TOKEN: "s3cret" }) as any[];
  const byKind = (kind: string) => items.filter((i) => i.kind === kind);
  assert.deepEqual(byKind("Secret")[0].stringData, { HCLOUD_TOKEN: "s3cret" });
  assert.match(byKind("ConfigMap")[0].data["spec.yaml"], /autoscale:/);
  assert.equal(byKind("ConfigMap")[0].data["cloud-config.yaml"], `address: "${AUTOSCALER.address}"\n`);
  const pod = byKind("Deployment")[0].spec.template.spec;
  assert.equal(byKind("Deployment")[0].spec.strategy.type, "Recreate");
  assert.equal(pod.initContainers[0].restartPolicy, "Always", "the agent is a sidecar");
  assert.ok(pod.containers[0].command.includes("--cloud-provider=externalgrpc"));
  assert.ok(pod.containers[0].command.includes("--enforce-node-group-min-size"));
  assert.ok(!JSON.stringify(byKind("Deployment")).includes("s3cret"), "the token is only in the secret");
});

test("the agent gets the autoscaler token under the name of the deploy one, never the deploy token", async () => {
  const { autoscalerCredentials } = await import("../src/autoscaler.js");
  const s = auto(); // Hetzner
  const deploy = { HCLOUD_TOKEN: "deploy" };
  assert.throws(() => autoscalerCredentials(s, ["HCLOUD_TOKEN"], deploy), /STARDUST_AUTOSCALER_TOKEN is not set/);
  assert.throws(() => autoscalerCredentials(s, ["HCLOUD_TOKEN"], { ...deploy, STARDUST_AUTOSCALER_TOKEN: "deploy" }), /same as HCLOUD_TOKEN/);
  assert.deepEqual(autoscalerCredentials(s, ["HCLOUD_TOKEN"], { ...deploy, STARDUST_AUTOSCALER_TOKEN: "own" }), { HCLOUD_TOKEN: "own" });
  const gcp = { ...s, provider: "gcp" as const };
  assert.deepEqual(
    autoscalerCredentials(gcp, ["GOOGLE_CREDENTIALS", "GOOGLE_PROJECT"], { GOOGLE_CREDENTIALS: "{deploy}", GOOGLE_PROJECT: "p", STARDUST_AUTOSCALER_TOKEN: "{own}" }),
    { GOOGLE_CREDENTIALS: "{own}", GOOGLE_PROJECT: "p" },
    "the project is the same; only the key is its own",
  );
});
