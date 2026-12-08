import assert from "node:assert/strict";
import { test } from "node:test";
import { advice, type AdvicePod } from "../src/status-advice.js";
import { describeStatus } from "../src/status.js";

const IMAGE = "ghcr.io/argenisleon/stardust-agent:";
const pod = (namespace: string, name: string, image?: string): AdvicePod => ({ metadata: { name, namespace }, spec: { nodeName: "shop-cp-1", containers: [{ name: "c", image: image ?? "registry.k8s.io/pause:3.10" }] } });
const ctx = (provider = "digitalocean") => ({ provider, agentImage: `${IMAGE}0.1.23` });

test("a cluster on the agent of this stardust, with its node guard, gets no advice", () => {
  const pods = [pod("stardust-apps", "deployer-1", `${IMAGE}0.1.23`), pod("stardust-storage", "stardust-node-guard-1", `${IMAGE}0.1.23`), pod("stardust-storage", "csi-do-node-x")];
  assert.deepEqual(advice(pods, ctx()), []);
});

test("pieces on an older agent are named with their version, and how to update them", () => {
  const pods = [pod("stardust-apps", "deployer-1", `${IMAGE}0.1.9`), pod("kube-system", "stardust-autoscaler-1", `${IMAGE}0.1.23`), pod("stardust-storage", "stardust-node-guard-1", `${IMAGE}0.1.19`)];
  const [line, ...rest] = advice(pods, ctx());
  assert.match(line!, /the deployer of the apps: agent 0\.1\.9; the node guard: agent 0\.1\.19\); this one carries agent 0\.1\.23.*plan and apply/);
  assert.doesNotMatch(line!, /node autoscaling/);
  assert.deepEqual(rest, []);
  // 0.1.10 is newer than 0.1.9: compared as numbers, not as text.
  assert.deepEqual(advice([pod("stardust-apps", "deployer-1", `${IMAGE}0.1.10`)], { provider: "digitalocean", agentImage: `${IMAGE}0.1.9` }), []);
});

test("on Google Cloud, an agent older than 0.1.20 also says what to do about a database with Input/output error", () => {
  const old = [pod("kube-system", "stardust-autoscaler-1", `${IMAGE}0.1.19`)];
  assert.match(advice(old, ctx("gcp")).join("\n"), /older than 0\.1\.20.*Input\/output error.*kubectl -n databases delete pod/s);
  assert.doesNotMatch(advice(old, ctx("digitalocean")).join("\n"), /Input\/output/);
  assert.doesNotMatch(advice([pod("kube-system", "stardust-autoscaler-1", `${IMAGE}0.1.21`)], ctx("gcp")).join("\n"), /Input\/output/);
});

test("volumes without a node guard say how to add it, where a guard exists for the provider", () => {
  const pods = [pod("stardust-storage", "csi-do-controller-0")];
  assert.match(advice(pods, ctx()).join("\n"), /no node guard.*platform_plan and platform_apply/s);
  assert.deepEqual(advice(pods, ctx("hetzner")), []);
  assert.deepEqual(advice([], ctx()), []);
});

test("Vultr's disk controller ending with code 139 names the node to cordon and the pod to delete", () => {
  const broken: AdvicePod = {
    ...pod("stardust-storage", "csi-vultr-controller-0"),
    status: { containerStatuses: [{ name: "csi-vultr-plugin", state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 139 } } }] },
  };
  const guard = pod("stardust-storage", "stardust-node-guard-1", `${IMAGE}0.1.23`);
  assert.match(advice([broken, guard], ctx("vultr")).join("\n"), /kubectl cordon shop-cp-1, then kubectl delete pod csi-vultr-controller-0 -n stardust-storage/);
  const other = { ...broken, status: { containerStatuses: [{ name: "x", state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 1 } } }] } };
  assert.deepEqual(advice([other, guard], ctx("vultr")), []);
});

test("status ends with what to do, only when it is given where the cluster runs", () => {
  const view = { nodes: [], pods: [pod("stardust-apps", "deployer-1", `${IMAGE}0.1.9`)], apps: [], databases: [], postgres: [] };
  assert.match(describeStatus("shop", view, ctx()), /\n\nWhat to do:\n- This cluster runs pieces of an older stardust/);
  assert.doesNotMatch(describeStatus("shop", view), /What to do/);
});
