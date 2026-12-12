import { AUTOSCALER } from "./autoscaler.js";
import { parseInstances } from "./aws.js";

/**
 * Lets go of the disks of a machine that is powered off.
 *
 * When a node goes down before its pods stop, Kubernetes keeps their disks
 * attached to it and only forces them loose after 6 minutes, because a node
 * that does not answer might still be writing. A database waits all that time
 * (measured: 6 min 48 s for MySQL). This guard asks the provider: when the
 * machine of a node that stopped answering is off, or gone, nothing can be
 * writing, so it marks the node out of service and Kubernetes moves its pods
 * and disks at once. A machine that is on but hung is never marked.
 */
export const GUARD = {
  name: "stardust-node-guard",
  namespace: "stardust-storage",
  taint: { key: "node.kubernetes.io/out-of-service", value: "nodeshutdown", effect: "NoExecute" },
  /** On the nodes this guard marked, so it only takes away its own marks. */
  annotation: "stardust.dev/out-of-service",
  /** A node must stop answering for this long before the provider is asked. */
  notReadySeconds: 40,
  intervalMs: 15_000,
};

export interface NodeView {
  name: string;
  ready: boolean;
  /** When it stopped being ready, in milliseconds. */
  notReadySince?: number;
  controlPlane: boolean;
  outOfService: boolean;
  markedByGuard: boolean;
}

export type Machine = "on" | "off" | "gone" | "unknown";

export interface GuardAction {
  node: string;
  action: "mark" | "unmark";
}

interface K8sNode {
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  spec?: { taints?: { key: string; effect: string }[] };
  status?: { conditions?: { type: string; status: string; lastTransitionTime?: string }[] };
}

function readiness(n: K8sNode): { ready: boolean; notReadySince?: number } {
  const ready = n.status?.conditions?.find((c) => c.type === "Ready");
  if (ready?.status === "True") return { ready: true };
  return { ready: false, notReadySince: ready?.lastTransitionTime ? Date.parse(ready.lastTransitionTime) : undefined };
}

function nodeView(n: K8sNode): NodeView {
  const labels = n.metadata.labels ?? {};
  const annotations = n.metadata.annotations ?? {};
  return {
    name: n.metadata.name,
    ...readiness(n),
    controlPlane: "node-role.kubernetes.io/control-plane" in labels,
    outOfService: (n.spec?.taints ?? []).some((t) => t.key === GUARD.taint.key),
    markedByGuard: GUARD.annotation in annotations,
  };
}

export function parseNodes(json: string): NodeView[] {
  // SAFETY: the body of GET /api/v1/nodes, a NodeList.
  return (JSON.parse(json) as { items: K8sNode[] }).items.map(nodeView);
}

/** The nodes whose machine is worth asking about: not answering for a while, and not marked yet. */
export function suspects(nodes: NodeView[], now: number): string[] {
  return nodes
    .filter((n) => !n.ready && !n.controlPlane && !n.outOfService && n.notReadySince !== undefined)
    .filter((n) => now - n.notReadySince! >= GUARD.notReadySeconds * 1000)
    .map((n) => n.name);
}

/** What to change: mark the suspects whose machine is off or gone, unmark the nodes that answer again. */
export function decide(nodes: NodeView[], machines: Record<string, Machine>, now: number): GuardAction[] {
  const actions: GuardAction[] = suspects(nodes, now)
    .filter((name) => machines[name] === "off" || machines[name] === "gone")
    .map((node) => ({ node, action: "mark" }));
  for (const n of nodes) if (n.ready && n.markedByGuard) actions.push({ node: n.name, action: "unmark" });
  return actions;
}

/** The state of a DigitalOcean droplet, from GET /v2/droplets?name=<node>. */
export function dropletMachine(json: string): Machine {
  // SAFETY: the body of the droplets list of DigitalOcean's API.
  const { droplets } = JSON.parse(json) as { droplets?: { status: string }[] };
  if (!droplets) return "unknown";
  if (droplets.length === 0) return "gone";
  if (droplets.length > 1) return "unknown";
  return droplets[0]!.status === "off" ? "off" : "on";
}

/** The body of a merge patch that marks or unmarks a node, keeping its other taints. */
export function guardPatch(node: K8sNode, action: GuardAction["action"]): unknown {
  const others = (node.spec?.taints ?? []).filter((t) => t.key !== GUARD.taint.key);
  return action === "mark"
    ? { metadata: { annotations: { [GUARD.annotation]: new Date().toISOString() } }, spec: { taints: [...others, GUARD.taint] } }
    : { metadata: { annotations: { [GUARD.annotation]: null } }, spec: { taints: others } };
}

/** The state of a Vultr instance, from GET /v2/instances?label=<node>. */
export function instanceMachine(json: string): Machine {
  // SAFETY: the body of the instances list of Vultr's API.
  const { instances } = JSON.parse(json) as { instances?: { power_status?: string }[] };
  if (!instances) return "unknown";
  if (instances.length === 0) return "gone";
  if (instances.length > 1) return "unknown";
  // "stopped" is the only state Vultr gives a halted machine; anything else may still write to its disks.
  return instances[0]!.power_status === "stopped" ? "off" : instances[0]!.power_status === "running" ? "on" : "unknown";
}

/** The state of a Google Cloud instance, from instances.aggregatedList filtered by its name. */
export function googleMachine(json: string): Machine {
  // SAFETY: the body of instances.aggregatedList of the Compute Engine API v1.
  const { items } = JSON.parse(json) as { items?: Record<string, { instances?: { status?: string }[] }> };
  if (!items) return "unknown";
  const found = Object.values(items).flatMap((scope) => scope.instances ?? []);
  if (found.length === 0) return "gone";
  if (found.length > 1) return "unknown";
  // A stopped or suspended machine cannot write; STOPPING or SUSPENDING still might.
  const status = found[0]!.status;
  return status === "TERMINATED" || status === "STOPPED" || status === "SUSPENDED" ? "off" : status === "RUNNING" ? "on" : "unknown";
}

/** The state of an AWS instance, from DescribeInstances filtered by its Name tag; a terminated one is gone. */
export function awsMachine(xml: string): Machine {
  if (!xml.includes("DescribeInstancesResponse")) return "unknown";
  const found = parseInstances(xml).filter((i) => i.state !== "terminated");
  if (found.length === 0) return "gone";
  if (found.length > 1) return "unknown";
  // "stopping" or "shutting-down" might still write; only a stopped machine cannot.
  return found[0]!.state === "stopped" ? "off" : found[0]!.state === "running" ? "on" : "unknown";
}

/**
 * Where the guard asks about a machine, by provider: the address for a node, how to read the answer, and the
 * variable of its token. `serviceAccount`: the variable holds the JSON key of a Google service account, whose
 * project goes in the address, and the guard trades it for an access token.
 */
export const GUARD_PROVIDERS = {
  digitalocean: { label: "DigitalOcean", tokenVar: "DIGITALOCEAN_ACCESS_TOKEN", url: (node: string) => `https://api.digitalocean.com/v2/droplets?name=${encodeURIComponent(node)}`, read: dropletMachine, onlyControlPlane: false, serviceAccount: false },
  // Vultr takes the key only from the addresses its user allows, and those are the control plane's (vultr-setup.ts).
  vultr: { label: "Vultr", tokenVar: "VULTR_API_KEY", url: (node: string) => `https://api.vultr.com/v2/instances?label=${encodeURIComponent(node)}`, read: instanceMachine, onlyControlPlane: true, serviceAccount: false },
  gcp: {
    label: "Google Cloud", tokenVar: "GOOGLE_CREDENTIALS_JSON",
    url: (node: string, project = "") => `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(project)}/aggregated/instances?filter=${encodeURIComponent(`name=${node}`)}`,
    read: googleMachine, onlyControlPlane: false, serviceAccount: true,
  },
  // AWS signs each call with the key (<id>:<secret>) instead of sending it: node-guard-main.ts asks through aws.ts.
  aws: {
    label: "AWS", tokenVar: "STARDUST_AWS_KEY",
    url: (node: string, region = "") => `https://ec2.${region}.amazonaws.com/?Action=DescribeInstances&Filter.1.Name=tag:Name&Filter.1.Value.1=${encodeURIComponent(node)}`,
    read: awsMachine, onlyControlPlane: false, serviceAccount: false,
  },
} as const;
export type GuardProvider = keyof typeof GUARD_PROVIDERS;

type Obj = Record<string, unknown>;

/** On the control plane when it can, or only there where the provider would refuse its key from another node. */
function onControlPlane(only: boolean): Obj {
  const match = { matchExpressions: [{ key: "node-role.kubernetes.io/control-plane", operator: "Exists" }] };
  return only
    ? { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [match] } }
    : { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 100, preference: match }] };
}

/** Runs from the agent image next to the disk driver, with its token, which can read the machines. */
export function guardManifests(tokenSecret: string, provider: GuardProvider = "digitalocean", region = ""): Obj[] {
  const { name, namespace } = GUARD;
  const labels = { app: name, "app.kubernetes.io/managed-by": "stardust" };
  const metadata = { name, namespace, labels };
  const rbac = "rbac.authorization.k8s.io";
  // Leaves a node that stopped answering after 10 s instead of 5 minutes, so it is there to mark it.
  const leaveSoon = ["node.kubernetes.io/not-ready", "node.kubernetes.io/unreachable"]
    .map((key) => ({ key, operator: "Exists", effect: "NoExecute", tolerationSeconds: 10 }));
  return [
    { apiVersion: "v1", kind: "ServiceAccount", metadata },
    // Nodes only: to read them and to change their taints.
    { apiVersion: `${rbac}/v1`, kind: "ClusterRole", metadata: { name, labels }, rules: [{ apiGroups: [""], resources: ["nodes"], verbs: ["get", "list", "patch"] }] },
    {
      apiVersion: `${rbac}/v1`, kind: "ClusterRoleBinding", metadata: { name, labels },
      roleRef: { apiGroup: rbac, kind: "ClusterRole", name }, subjects: [{ kind: "ServiceAccount", name, namespace }],
    },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata,
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        selector: { matchLabels: { app: name } },
        template: {
          metadata: { labels },
          spec: {
            serviceAccountName: name,
            // On the control plane when it can: a worker that goes down does not take the guard with it.
            tolerations: [{ key: "node-role.kubernetes.io/control-plane", operator: "Exists", effect: "NoSchedule" }, ...leaveSoon],
            affinity: { nodeAffinity: onControlPlane(GUARD_PROVIDERS[provider].onlyControlPlane) },
            securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: "guard", image: AUTOSCALER.agentImage,
              command: ["tini", "--", "bun", "src/node-guard-main.ts"],
              env: [
                { name: "STARDUST_GUARD_PROVIDER", value: provider },
                { name: GUARD_PROVIDERS[provider].tokenVar, valueFrom: { secretKeyRef: { name: tokenSecret, key: "access-token" } } },
                // AWS is asked by region.
                ...(provider === "aws" ? [{ name: "AWS_REGION", value: region }] : []),
                { name: "NODE_EXTRA_CA_CERTS", value: "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt" },
              ],
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "128Mi" } },
            }],
          },
        },
      },
    },
  ];
}
