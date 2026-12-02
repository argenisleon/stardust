import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Autoscaler, createServer, listen } from "../src/agent.js";
import { AUTOSCALER, autoscalerManifests } from "../src/autoscaler.js";
import { parseSpec, providerId, type Node } from "../src/spec.js";

/**
 * Runs the real Cluster Autoscaler binary against a real Kubernetes API (no
 * kubelets: nodes and pods are plain API objects) and the stardust agent.
 * Only the machines are fake: "applying" creates or deletes Node objects.
 *
 *   STARDUST_TEST_KUBECONFIG  kubeconfig of a disposable API server (envtest)
 *   STARDUST_TEST_CA          path to the cluster-autoscaler binary
 *   STARDUST_KUBECTL          kubectl binary (default: kubectl)
 */
const kubeconfig = process.env.STARDUST_TEST_KUBECONFIG;
const caBinary = process.env.STARDUST_TEST_CA;
const kubectlBin = process.env.STARDUST_KUBECTL ?? "kubectl";
const skip = (!kubeconfig || !caBinary) && "needs STARDUST_TEST_KUBECONFIG and STARDUST_TEST_CA";

const kubectl = (args: string[], stdin?: object, config = kubeconfig!) =>
  execFileSync(kubectlBin, ["--kubeconfig", config, ...args], { input: stdin ? JSON.stringify(stdin) : undefined, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });

function createNode(name: string): void {
  const resources = { cpu: "2", memory: "4Gi", pods: "110" };
  kubectl(["apply", "-f", "-"], {
    apiVersion: "v1", kind: "Node",
    metadata: { name, labels: { "kubernetes.io/hostname": name, "kubernetes.io/os": "linux", "kubernetes.io/arch": "amd64" } },
    spec: { providerID: providerId("demo", name) },
  });
  // The kubelet registers this for every node; newer Cluster Autoscaler versions require it.
  kubectl(["apply", "-f", "-"], { apiVersion: "storage.k8s.io/v1", kind: "CSINode", metadata: { name }, spec: { drivers: [] } });
  // The API server marks new nodes not-ready; in a real cluster the controller manager lifts that.
  kubectl(["patch", "node", name, "--type=merge", "-p", JSON.stringify({ spec: { taints: null } })]);
  const now = new Date().toISOString();
  // Cluster Autoscaler only models new nodes on ones that have been Ready for over a minute.
  const since = new Date(Date.now() - 10 * 60_000).toISOString();
  kubectl(["patch", "node", name, "--subresource=status", "--type=merge", "-p", JSON.stringify({
    status: { capacity: resources, allocatable: resources, conditions: [{ type: "Ready", status: "True", reason: "KubeletReady", lastHeartbeatTime: now, lastTransitionTime: since }] },
  })]);
}

function createPod(name: string, cpu: string, nodeName?: string): void {
  kubectl(["apply", "-f", "-"], {
    apiVersion: "v1", kind: "Pod", metadata: { name, namespace: "default" },
    spec: { ...(nodeName ? { nodeName } : {}), containers: [{ name: "app", image: "example.invalid/app", resources: { requests: { cpu } } }] },
  });
  const status = nodeName
    ? { phase: "Running", conditions: [{ type: "PodScheduled", status: "True" }, { type: "Ready", status: "True" }] }
    : { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/2 nodes are available: insufficient cpu" }] };
  kubectl(["patch", "pod", name, "-n", "default", "--subresource=status", "--type=merge", "-p", JSON.stringify({ status })]);
}

const nodeNames = () => kubectl(["get", "nodes", "-o", "name"]).split("\n").filter(Boolean).map((n) => n.replace("node/", "")).sort();

async function until(what: string, check: () => boolean, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

let ca: ChildProcess | undefined;
let caLog = "";
after(() => void ca?.kill("SIGKILL"));

test("the real Cluster Autoscaler scales a stardust pool up and back down", { skip, timeout: 240_000 }, async () => {
  kubectl(["delete", "pods", "--all", "-n", "default", "--force", "--grace-period=0", "--ignore-not-found"]);
  kubectl(["delete", "nodes,csinodes", "--all", "--ignore-not-found"]);

  const spec = parseSpec(`
name: demo
provider: hetzner
region: nbg1
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools:
  - { name: web, count: 2, autoscale: { min: 2, max: 4 } }`);

  // Install what stardust would install, and run both programs with the permissions it grants.
  kubectl(["apply", "-f", "-"], { apiVersion: "v1", kind: "List", items: autoscalerManifests(spec, { HCLOUD_TOKEN: "test-token" }) });
  const dir = mkdtempSync(path.join(tmpdir(), "stardust-ca-"));
  const token = kubectl(["create", "token", AUTOSCALER.name, "-n", AUTOSCALER.namespace]).trim();
  const asServiceAccount = path.join(dir, "kubeconfig");
  writeFileSync(asServiceAccount, readFileSync(kubeconfig!, "utf8").replace(/token: [^}\s]+/, `token: ${token}`));
  const canI = (verb: string, resource: string, namespace?: string) =>
    kubectl(["auth", "can-i", verb, resource, ...(namespace ? ["-n", namespace] : [])], undefined, asServiceAccount).trim();
  assert.equal(canI("update", "secrets", "kube-system"), "yes", "the agent can store the state");
  assert.equal(canI("create", "leases.coordination.k8s.io", "kube-system"), "yes", "the agent can lock the state");

  const applies: string[][] = [];
  const agent = new Autoscaler({
    loadSpec: async () => spec,
    loadMembers: async () => ({}),
    // Stand-in for the cloud: machines appear and disappear as Kubernetes nodes.
    apply: async (_spec, nodes: Node[]) => {
      const wanted = nodes.filter((n) => n.group === "web").map((n) => n.name);
      applies.push(wanted);
      const present = nodeNames();
      for (const name of wanted) if (!present.includes(name)) createNode(name);
    },
    forgetNode: async (name) => void kubectl(["delete", "node", name, "--ignore-not-found"], undefined, asServiceAccount),
    log: () => {},
  });
  await agent.start();
  const server = createServer(agent);
  const port = await listen(server, "127.0.0.1:0");

  createNode("demo-web-1");
  createNode("demo-web-2");
  // Both nodes are full, and two more pods are waiting for room.
  createPod("busy-1", "1800m", "demo-web-1");
  createPod("busy-2", "1800m", "demo-web-2");
  createPod("waiting-1", "1500m");
  createPod("waiting-2", "1500m");

  writeFileSync(path.join(dir, "cloud-config.yaml"), `address: "127.0.0.1:${port}"\n`);
  ca = spawn(caBinary!, [
    "--cloud-provider=externalgrpc", `--cloud-config=${path.join(dir, "cloud-config.yaml")}`, `--kubeconfig=${asServiceAccount}`,
    `--namespace=${AUTOSCALER.namespace}`, "--leader-elect=false", "--enforce-node-group-min-size", "--scan-interval=2s", "--max-node-provision-time=60s",
    "--scale-down-unneeded-time=4s", "--scale-down-delay-after-add=4s", "--scale-down-delay-after-delete=2s",
    "--scale-down-delay-after-failure=4s", "--unremovable-node-recheck-timeout=4s", "--v=4",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  ca.stdout!.on("data", (d) => (caLog += d));
  ca.stderr!.on("data", (d) => (caLog += d));

  try {
    await until("scale up to 4 nodes", () => agent.targetSize("web") === 4 && nodeNames().length === 4, Number(process.env.STARDUST_TEST_TIMEOUT ?? 90_000));
    assert.deepEqual(nodeNames(), ["demo-web-1", "demo-web-2", "demo-web-3", "demo-web-4"]);
    assert.deepEqual(applies.at(-1), ["demo-web-1", "demo-web-2", "demo-web-3", "demo-web-4"]);

    // The load goes away: the two new nodes are empty and should be removed, the busy ones kept.
    kubectl(["delete", "pods", "waiting-1", "waiting-2", "-n", "default", "--force", "--grace-period=0"]);
    await until("scale down to 2 nodes", () => agent.targetSize("web") === 2 && nodeNames().length === 2);
    assert.deepEqual(nodeNames(), ["demo-web-1", "demo-web-2"], "the nodes with workloads are the ones kept");
    assert.ok(!/is forbidden/.test(caLog), `Cluster Autoscaler was denied something:\n${caLog.split("\n").filter((l) => l.includes("is forbidden")).slice(0, 5).join("\n")}`);
  } catch (err) {
    if (process.env.STARDUST_TEST_CA_LOG) writeFileSync(process.env.STARDUST_TEST_CA_LOG, caLog);
    throw err;
  } finally {
    ca.kill("SIGKILL");
    server.forceShutdown();
  }
});
