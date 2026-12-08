import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterView, describeStatus, type ClusterView } from "../src/status.js";

const node = (name: string, ready: boolean, extra: Partial<ClusterView["nodes"][number]> = {}) => ({
  metadata: { name, labels: name.includes("cp") ? { "node-role.kubernetes.io/control-plane": "" } : {} },
  status: { conditions: [{ type: "Ready", status: ready ? "True" : "Unknown", reason: ready ? "KubeletReady" : "NodeStatusUnknown" }] },
  ...extra,
});

// What the new-user test saw on 2026-12-08: the only worker powered off, so the app, its database and Traefik had nowhere to go.
const workerOff: ClusterView = {
  nodes: [
    node("shop-cp-1", true),
    node("shop-web-1", false, { spec: { unschedulable: true, taints: [{ key: "node.kubernetes.io/out-of-service", effect: "NoExecute" }] } }),
  ],
  pods: [
    { metadata: { name: "whoami-6d9f", namespace: "stardust-apps" }, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", message: "0/2 nodes are available: 1 node(s) had untolerated taint. preemption: 0/2 nodes are available: 2 Preemption is not helpful for scheduling." }] } },
    { metadata: { name: "appdb-1", namespace: "databases" }, status: { phase: "Pending" } },
    { metadata: { name: "nightly-123", namespace: "databases", ownerReferences: [{ kind: "Job" }] }, status: { phase: "Pending" } },
    { metadata: { name: "theirs-1", namespace: "default" }, status: { phase: "Pending" } },
    { metadata: { name: "kube-proxy-x", namespace: "kube-system", ownerReferences: [{ kind: "DaemonSet" }] }, spec: { nodeName: "shop-web-1" }, status: { phase: "Pending" } },
  ],
  apps: [{ metadata: { name: "whoami" }, spec: { replicas: 1 }, status: { readyReplicas: 0 } }],
  databases: [],
  postgres: [{ metadata: { name: "appdb" }, spec: { instances: 1 }, status: { phase: "Waiting for the instances to become active", readyInstances: 0 } }],
};

test("a powered-off worker: the node guard's mark, the app and the database short, and why their pods wait", () => {
  const out = describeStatus("shop", workerOff);
  assert.match(out, /^Cluster 'shop': \d+ problem\(s\) found\./);
  assert.match(out, /shop-web-1 \(worker\): NOT READY \(NodeStatusUnknown\); no new pods \(cordoned\); marked out of service by the node guard/);
  assert.match(out, /shop-cp-1 \(control plane\): Ready$/m);
  assert.match(out, /whoami: 0 of 1 ready \(short\)/);
  assert.match(out, /PostgreSQL appdb: 0 of 1 instance\(s\) ready/);
  assert.match(out, /stardust-apps\/whoami-6d9f: Pending: 0\/2 nodes are available/);
  assert.ok(!out.includes("nightly-123"), "a job that waits is not a problem");
  assert.ok(!out.includes("kube-proxy-x") && /1 pod\(s\) that every node runs/.test(out), "what every node runs is counted, not listed");
  assert.ok(!out.includes("Preemption"), out);
  assert.match(out, /1 other pod\(s\) not well in namespaces stardust does not manage/);
});

test("a container that keeps crashing says its exit code, and a well cluster says so", () => {
  const crashing: ClusterView = {
    ...workerOff,
    nodes: [node("shop-cp-1", true), node("shop-web-1", true)],
    pods: [{
      metadata: { name: "csi-controller-0", namespace: "stardust-storage" }, spec: { nodeName: "shop-cp-1" },
      status: { phase: "Running", containerStatuses: [{ name: "csi-attacher", ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 139, reason: "Error" } } }] },
    }],
    apps: [], postgres: [],
  };
  assert.match(describeStatus("shop", crashing), /stardust-storage\/csi-controller-0 on shop-cp-1: CrashLoopBackOff in csi-attacher, last exit code 139 \(Error\), 7 restart\(s\)/);
  const well = { ...crashing, pods: [] };
  assert.match(describeStatus("shop", well), /^Cluster 'shop': every node is Ready and everything stardust runs is well\./);
});

test("the cluster is read with kubectl, and an API that does not answer fails on the nodes", async () => {
  const asked: string[] = [];
  const view = await clusterView(async (args) => {
    asked.push(args.slice(0, 2).join(" "));
    if (args.includes("clusters.postgresql.cnpg.io")) throw new Error("the server doesn't have a resource type");
    return JSON.stringify({ items: [] });
  });
  assert.deepEqual(view.postgres, [], "no PostgreSQL operator: no databases, not an error");
  assert.ok(asked.includes("get nodes") && asked.includes("get pods"));
  await assert.rejects(clusterView(async () => { throw new Error("Unable to connect to the server"); }), /Unable to connect/);
});
