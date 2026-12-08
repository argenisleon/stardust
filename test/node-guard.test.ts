import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, dropletMachine, googleMachine, GUARD, GUARD_PROVIDERS, guardManifests, instanceMachine, guardPatch, parseNodes, suspects } from "../src/node-guard.js";

const now = Date.parse("2026-12-07T05:00:00Z");
const ago = (s: number) => new Date(now - s * 1000).toISOString();

function node(name: string, opts: { ready?: boolean; since?: string; controlPlane?: boolean; taints?: { key: string; effect: string }[]; marked?: boolean } = {}) {
  return {
    metadata: {
      name,
      labels: opts.controlPlane ? { "node-role.kubernetes.io/control-plane": "" } : {},
      annotations: opts.marked ? { [GUARD.annotation]: ago(60) } : {},
    },
    spec: { taints: opts.taints ?? [] },
    status: { conditions: [{ type: "Ready", status: opts.ready === false ? "Unknown" : "True", lastTransitionTime: opts.since ?? ago(3600) }] },
  };
}
const list = (...items: unknown[]) => JSON.stringify({ items });
const outOfService = { key: GUARD.taint.key, effect: "NoExecute" };

test("only a worker that stopped answering a while ago is worth asking the provider about", () => {
  const nodes = parseNodes(list(
    node("web-1", { ready: false, since: ago(60) }),
    node("web-2", { ready: false, since: ago(10) }), // too soon: a blip
    node("web-3"),
    node("cp-1", { ready: false, since: ago(600), controlPlane: true }),
    node("web-4", { ready: false, since: ago(600), taints: [outOfService] }), // already marked
  ));
  assert.deepEqual(suspects(nodes, now), ["web-1"]);
});

test("a node is marked when its machine is off or gone, never when it is on or in doubt", () => {
  const nodes = parseNodes(list(...["off", "gone", "on", "unknown"].map((m) => node(`web-${m}`, { ready: false, since: ago(120) }))));
  const actions = decide(nodes, { "web-off": "off", "web-gone": "gone", "web-on": "on", "web-unknown": "unknown" }, now);
  assert.deepEqual(actions, [{ node: "web-off", action: "mark" }, { node: "web-gone", action: "mark" }]);
});

test("the mark is taken away when the node answers again, and only the guard's own", () => {
  const nodes = parseNodes(list(
    node("web-1", { taints: [outOfService], marked: true }),
    node("web-2", { taints: [outOfService] }), // marked by someone else: left alone
    node("web-3", { ready: false, since: ago(120), taints: [outOfService], marked: true }), // still down
  ));
  assert.deepEqual(decide(nodes, {}, now), [{ node: "web-1", action: "unmark" }]);
});

test("the droplet list says whether a machine is on, off or gone", () => {
  assert.equal(dropletMachine(JSON.stringify({ droplets: [{ status: "off" }] })), "off");
  assert.equal(dropletMachine(JSON.stringify({ droplets: [{ status: "active" }] })), "on");
  assert.equal(dropletMachine(JSON.stringify({ droplets: [{ status: "new" }] })), "on");
  assert.equal(dropletMachine(JSON.stringify({ droplets: [] })), "gone");
  assert.equal(dropletMachine(JSON.stringify({ droplets: [{ status: "off" }, { status: "active" }] })), "unknown", "two machines with that name");
  assert.equal(dropletMachine(JSON.stringify({ id: "unauthorized" })), "unknown");
});

test("marking keeps the other taints of the node, and unmarking removes only the guard's", () => {
  const other = { key: "node.kubernetes.io/unreachable", effect: "NoExecute" };
  const mark = guardPatch(node("web-1", { taints: [other] }), "mark") as any;
  assert.deepEqual(mark.spec.taints, [other, GUARD.taint]);
  assert.ok(mark.metadata.annotations[GUARD.annotation]);
  const unmark = guardPatch(node("web-1", { taints: [other, outOfService] }), "unmark") as any;
  assert.deepEqual(unmark.spec.taints, [other]);
  assert.equal(unmark.metadata.annotations[GUARD.annotation], null);
});

test("the guard can only read and taint nodes, and leaves a dead node in seconds", () => {
  const items = guardManifests("csi-do-token") as any[];
  const role = items.find((i) => i.kind === "ClusterRole");
  assert.deepEqual(role.rules, [{ apiGroups: [""], resources: ["nodes"], verbs: ["get", "list", "patch"] }]);
  const pod = items.find((i) => i.kind === "Deployment").spec.template.spec;
  const leave = pod.tolerations.filter((t: any) => t.effect === "NoExecute");
  assert.deepEqual(leave.map((t: any) => t.tolerationSeconds), [10, 10]);
  assert.equal(pod.containers[0].env[1].valueFrom.secretKeyRef.name, "csi-do-token");
});

test("a Vultr instance is off only when Vultr says stopped", () => {
  const of = (power_status?: string) => instanceMachine(JSON.stringify({ instances: [{ power_status }] }));
  assert.equal(of("stopped"), "off");
  assert.equal(of("running"), "on");
  assert.equal(of(undefined), "unknown", "a state it does not know never marks a node");
  assert.equal(instanceMachine(JSON.stringify({ instances: [] })), "gone");
  assert.equal(instanceMachine(JSON.stringify({ instances: [{ power_status: "stopped" }, { power_status: "running" }] })), "unknown", "two machines with that label");
  assert.equal(instanceMachine(JSON.stringify({ error: "Unauthorized IP address" })), "unknown");
  assert.equal(GUARD_PROVIDERS.vultr.url("shop-web-1"), "https://api.vultr.com/v2/instances?label=shop-web-1");
  const env = (guardManifests("csi-vultr-token", "vultr") as any[]).find((o) => o.kind === "Deployment").spec.template.spec.containers[0].env;
  assert.deepEqual(env.map((e: { name: string }) => e.name).slice(0, 2), ["STARDUST_GUARD_PROVIDER", "VULTR_API_KEY"]);
});

test("on Vultr the guard runs only on the control plane, whose addresses its key is allowed from", () => {
  const affinity = (provider: "digitalocean" | "vultr") => (guardManifests("t", provider) as any[]).find((o) => o.kind === "Deployment").spec.template.spec.affinity.nodeAffinity;
  assert.ok(affinity("vultr").requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].key.endsWith("control-plane"));
  assert.ok(affinity("digitalocean").preferredDuringSchedulingIgnoredDuringExecution, "elsewhere a worker will do when the control plane has no room");
});

test("on Google Cloud only a stopped or suspended machine is off, and the guard asks with the key of the disks", () => {
  const of = (status?: string) => googleMachine(JSON.stringify({ items: { "zones/us-central1-a": { instances: [{ status }] }, "zones/us-east1-b": {} } }));
  assert.equal(of("TERMINATED"), "off");
  assert.equal(of("SUSPENDED"), "off");
  assert.equal(of("RUNNING"), "on");
  assert.equal(of("STOPPING"), "unknown", "it may still be writing");
  assert.equal(googleMachine(JSON.stringify({ items: { "zones/us-central1-a": {} } })), "gone");
  assert.equal(googleMachine("{}"), "unknown");
  assert.equal(GUARD_PROVIDERS.gcp.url("shop-web-1", "p"), "https://compute.googleapis.com/compute/v1/projects/p/aggregated/instances?filter=name%3Dshop-web-1");
  const guard = (guardManifests("csi-gcp-token", "gcp") as any[]).find((o) => o.kind === "Deployment").spec.template.spec.containers[0];
  assert.deepEqual(guard.env[1], { name: "GOOGLE_CREDENTIALS_JSON", valueFrom: { secretKeyRef: { name: "csi-gcp-token", key: "access-token" } } });
});
