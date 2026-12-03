/**
 * Canine does not write disruption budgets, so draining a node could take
 * every replica of an application at once. This creates one for each of its
 * deployments with two or more replicas.
 */

type Obj = Record<string, unknown>;

/**
 * Runs in the cluster on plain Node.js. The budgets belong to their deployment,
 * so Kubernetes deletes them with it; with one replica they allow draining.
 */
export const BUDGETS_SCRIPT = `
const { readFileSync } = require("node:fs");
const base = process.env.KUBE_API || "https://kubernetes.default.svc";
const token = readFileSync(process.env.KUBE_TOKEN || "/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8").trim();
const call = async (path, body, method = body ? "POST" : "GET") => {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok && !(body && res.status === 409) && !(method === "DELETE" && res.status === 404)) throw new Error(path + ": HTTP " + res.status);
  return res.json();
};
// When in doubt it counts as covering: two budgets on one pod stop its node from draining.
const covers = (selector, labels) => {
  if (!selector) return false;
  if ((selector.matchExpressions || []).length) return true;
  return Object.entries(selector.matchLabels || {}).every(([k, v]) => labels[k] === v);
};
(async () => {
  const deployments = (await call("/apis/apps/v1/deployments?labelSelector=" + encodeURIComponent("caninemanaged=true"))).items;
  const budgets = (await call("/apis/policy/v1/poddisruptionbudgets")).items;
  let failed = 0;
  for (const d of deployments) {
    const { namespace, name, uid, deletionTimestamp } = d.metadata;
    if (deletionTimestamp) continue;
    const labels = d.spec.template.metadata?.labels || {};
    // Its pods must be on one node, so one cannot move before the other and a budget would stop the node from draining.
    if (labels["stardust.dev/canine-disk"]) {
      // From before it had a disk. Only one of ours.
      if (!budgets.some((b) => b.metadata.namespace === namespace && b.metadata.name === "stardust-" + name && b.metadata.labels?.["app.kubernetes.io/managed-by"] === "stardust")) continue;
      try {
        await call("/apis/policy/v1/namespaces/" + namespace + "/poddisruptionbudgets/stardust-" + name, undefined, "DELETE");
        console.log("removed the budget of " + namespace + "/" + name + ", which now has a disk");
      } catch (err) {
        failed++;
        console.error(String(err));
      }
      continue;
    }
    if ((d.spec.replicas ?? 1) < 2) continue;
    if (budgets.some((b) => b.metadata.namespace === namespace && covers(b.spec.selector, labels))) continue;
    const budget = {
      apiVersion: "policy/v1", kind: "PodDisruptionBudget",
      metadata: {
        name: "stardust-" + name, namespace, labels: { "app.kubernetes.io/managed-by": "stardust" },
        ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name, uid }],
      },
      // Pods that are not working do not keep their node from draining.
      spec: { maxUnavailable: 1, unhealthyPodEvictionPolicy: "AlwaysAllow", selector: d.spec.selector },
    };
    try {
      await call("/apis/policy/v1/namespaces/" + namespace + "/poddisruptionbudgets", budget);
      budgets.push(budget);
      console.log("protected " + namespace + "/" + name);
    } catch (err) {
      failed++;
      console.error(String(err));
    }
  }
  if (failed) process.exitCode = 1;
})().catch((err) => { console.error(String(err)); process.exitCode = 1; });
`;

export const BUDGETS = {
  name: "canine-budgets",
  image: "docker.io/library/node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a",
};

export function budgetManifests(namespace: string): Obj[] {
  const labels = { "app.kubernetes.io/name": BUDGETS.name, "app.kubernetes.io/managed-by": "stardust" };
  const metadata = { name: BUDGETS.name, namespace, labels };
  return [
    { apiVersion: "v1", kind: "ServiceAccount", metadata },
    {
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: { name: BUDGETS.name, labels },
      rules: [
        { apiGroups: ["apps"], resources: ["deployments"], verbs: ["list"] },
        { apiGroups: ["policy"], resources: ["poddisruptionbudgets"], verbs: ["list", "create", "delete"] },
      ],
    },
    {
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRoleBinding", metadata: { name: BUDGETS.name, labels },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: BUDGETS.name },
      subjects: [{ kind: "ServiceAccount", name: BUDGETS.name, namespace }],
    },
    {
      apiVersion: "batch/v1", kind: "CronJob", metadata,
      spec: {
        schedule: "*/5 * * * *", concurrencyPolicy: "Forbid", successfulJobsHistoryLimit: 1, failedJobsHistoryLimit: 1,
        jobTemplate: {
          spec: {
            backoffLimit: 0, activeDeadlineSeconds: 180,
            template: {
              metadata: { labels },
              spec: {
                serviceAccountName: BUDGETS.name, restartPolicy: "Never",
                securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } },
                containers: [{
                  name: "budgets", image: BUDGETS.image, command: ["node", "-e", BUDGETS_SCRIPT],
                  env: [{ name: "NODE_EXTRA_CA_CERTS", value: "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt" }],
                  securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
                  resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "128Mi" } },
                }],
              },
            },
          },
        },
      },
    },
  ];
}
