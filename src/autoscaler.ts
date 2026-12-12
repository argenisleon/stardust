import { parseAwsKey } from "./aws.js";
import { SpecError, stringifySpec, type Spec } from "./spec.js";

/**
 * Kubernetes objects that run node autoscaling inside the cluster: the
 * upstream Cluster Autoscaler, which decides when to add or remove nodes, and
 * the stardust agent next to it, which creates and deletes the machines.
 */

type Obj = Record<string, unknown>;

export const AUTOSCALER = {
  namespace: "kube-system",
  name: "stardust-autoscaler",
  /** Local to the pod: the agent has no authentication of its own, so it is not exposed on the network. */
  address: "127.0.0.1:8086",
  // Cluster Autoscaler follows Kubernetes minor versions; this one matches the Kubernetes that the default Talos ships.
  clusterAutoscalerImage: process.env.STARDUST_CA_IMAGE ?? "registry.k8s.io/autoscaling/cluster-autoscaler:v1.37.0",
  agentImage: process.env.STARDUST_AGENT_IMAGE ?? "ghcr.io/argenisleon/stardust-agent:0.1.25",
};

/**
 * The agent gets a token of its own, never the deploy token: it is kept in the
 * cluster, so it must not be able to delete the firewalls, load balancers or
 * anything else of the account (docs/user-flow.md).
 */
export const AUTOSCALER_TOKEN = "STARDUST_AUTOSCALER_TOKEN";

/** The deploy credential of each provider, which the autoscaler token replaces in the cluster. */
export const DEPLOY_CREDENTIAL: Record<Spec["provider"], string> = {
  digitalocean: "DIGITALOCEAN_TOKEN",
  hetzner: "HCLOUD_TOKEN",
  vultr: "VULTR_API_KEY",
  gcp: "GOOGLE_CREDENTIALS",
  // With AWS_ACCESS_KEY_ID: the token kept in the cluster is both, as <id>:<secret> (aws.ts).
  aws: "AWS_SECRET_ACCESS_KEY",
};

/**
 * What the agent finds in its environment, by the names OpenTofu reads:
 * the autoscaler token under the name of the deploy one, and the rest (the
 * Google Cloud project) as given.
 */
export function autoscalerCredentials(spec: Spec, credentialEnv: string[], env: Record<string, string | undefined> = process.env): Record<string, string> {
  const deploy = DEPLOY_CREDENTIAL[spec.provider];
  const own = env[AUTOSCALER_TOKEN]?.trim();
  if (!own) throw new SpecError(`${AUTOSCALER_TOKEN} is not set: the autoscaler keeps a token of its own in the cluster, limited to machines. See requirements.`);
  if (own === env[deploy]?.trim()) throw new SpecError(`${AUTOSCALER_TOKEN} is the same as ${deploy}. It is kept in the cluster, so it must be a token of its own, limited to what requirements lists.`);
  if (spec.provider === "aws") return awsAutoscalerCredentials(own, env);
  const credentials: Record<string, string> = {};
  for (const name of credentialEnv) {
    const value = name === deploy ? own : env[name]?.trim();
    if (!value) throw new SpecError(`${name} is not set; the autoscaler needs it.`);
    credentials[name] = value;
  }
  return credentials;
}

/** On AWS the token of the autoscaler is a key of its own, `<id>:<secret>`, given to OpenTofu as the two variables. */
function awsAutoscalerCredentials(own: string, env: Record<string, string | undefined>): Record<string, string> {
  const key = parseAwsKey(own);
  if (typeof key === "string") throw new SpecError(`${AUTOSCALER_TOKEN}: ${key}`);
  if (key.id === env.AWS_ACCESS_KEY_ID?.trim()) throw new SpecError(`${AUTOSCALER_TOKEN} is the key of AWS_ACCESS_KEY_ID. It is kept in the cluster, so it must be a key of its own, of a user limited to what requirements lists.`);
  return { AWS_ACCESS_KEY_ID: key.id, AWS_SECRET_ACCESS_KEY: key.secret };
}

const PROBE = `require('net').connect(${AUTOSCALER.address.split(":")[1]}, '${AUTOSCALER.address.split(":")[0]}').on('connect', () => process.exit(0)).on('error', () => process.exit(1))`;

export const hasAutoscaling = (spec: Spec) => spec.pools.some((p) => p.autoscale);

/** What Cluster Autoscaler needs to read the cluster, evict pods and taint nodes. */
const clusterAutoscalerRules = [
  { apiGroups: [""], resources: ["events", "endpoints"], verbs: ["create", "patch"] },
  { apiGroups: [""], resources: ["pods/eviction"], verbs: ["create"] },
  { apiGroups: [""], resources: ["pods/status"], verbs: ["update"] },
  { apiGroups: [""], resources: ["nodes"], verbs: ["watch", "list", "get", "update", "patch"] },
  { apiGroups: [""], resources: ["namespaces", "pods", "services", "replicationcontrollers", "persistentvolumeclaims", "persistentvolumes"], verbs: ["watch", "list", "get"] },
  { apiGroups: ["apps"], resources: ["statefulsets", "replicasets", "daemonsets", "deployments"], verbs: ["watch", "list", "get"] },
  { apiGroups: ["batch"], resources: ["jobs", "cronjobs"], verbs: ["watch", "list", "get", "patch"] },
  { apiGroups: ["policy"], resources: ["poddisruptionbudgets"], verbs: ["watch", "list"] },
  { apiGroups: ["storage.k8s.io"], resources: ["storageclasses", "csinodes", "csidrivers", "csistoragecapacities", "volumeattachments"], verbs: ["watch", "list", "get"] },
  { apiGroups: ["resource.k8s.io"], resources: ["resourceclaims", "resourceslices", "deviceclasses"], verbs: ["watch", "list", "get"] },
  { apiGroups: ["coordination.k8s.io"], resources: ["leases"], verbs: ["watch", "list", "get", "create", "update"] },
  { apiGroups: [""], resources: ["configmaps"], verbs: ["watch", "list", "get", "create", "update"] },
];

/** What the agent needs: the OpenTofu state (a secret and its lock) and removing deleted nodes. */
const agentClusterRules = [{ apiGroups: [""], resources: ["nodes"], verbs: ["delete"] }];
const agentNamespaceRules = [
  { apiGroups: [""], resources: ["secrets"], verbs: ["get", "list", "create", "update", "delete"] },
  { apiGroups: ["coordination.k8s.io"], resources: ["leases"], verbs: ["get", "list", "create", "update", "delete"] },
];

/**
 * `credentials` are the provider credentials the agent uses to create
 * machines, by environment variable name (see autoscalerCredentials: the
 * autoscaler token, never the deploy one). They are stored in the cluster as a
 * secret: anyone who can read secrets in kube-system can create and delete
 * machines in that provider account, but not delete the rest of it.
 */
export function autoscalerManifests(spec: Spec, credentials: Record<string, string>): Obj[] {
  const { namespace, name } = AUTOSCALER;
  const meta = (n: string, namespaced = true) => ({ name: n, ...(namespaced ? { namespace } : {}), labels: { "app.kubernetes.io/name": name, "app.kubernetes.io/managed-by": "stardust" } });
  const subject = [{ kind: "ServiceAccount", name, namespace }];
  const controlPlane = "node-role.kubernetes.io/control-plane";
  // The agent only needs the machines, and one of an earlier version would reject a spec with applications.
  const { apps: _apps, ...cluster } = spec;

  return [
    { apiVersion: "v1", kind: "ServiceAccount", metadata: meta(name) },
    { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: meta(name, false), rules: [...clusterAutoscalerRules, ...agentClusterRules] },
    { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRoleBinding", metadata: meta(name, false), roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name }, subjects: subject },
    { apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: meta(name), rules: agentNamespaceRules },
    { apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: meta(name), roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name }, subjects: subject },
    { apiVersion: "v1", kind: "ConfigMap", metadata: meta(`${name}-spec`), data: { "spec.yaml": stringifySpec(cluster), "cloud-config.yaml": `address: "${AUTOSCALER.address}"\n` } },
    { apiVersion: "v1", kind: "Secret", metadata: meta(`${name}-credentials`), type: "Opaque", stringData: credentials },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata: meta(name),
      spec: {
        replicas: 1,
        // Never two at once: they would both change the same machines.
        strategy: { type: "Recreate" },
        selector: { matchLabels: { "app.kubernetes.io/name": name } },
        template: {
          metadata: { labels: { "app.kubernetes.io/name": name } },
          spec: {
            serviceAccountName: name,
            priorityClassName: "system-cluster-critical",
            // On the control plane, so the autoscaler never removes the node it runs on.
            nodeSelector: { [controlPlane]: "" },
            tolerations: [{ key: controlPlane, operator: "Exists", effect: "NoSchedule" }],
            // Long enough for an apply in flight to finish and release the state lock.
            terminationGracePeriodSeconds: 900,
            // The agent runs as an unprivileged user and writes its working files to a volume.
            securityContext: { fsGroup: 1000 },
            // A sidecar: started first and kept running, so Cluster Autoscaler always finds it.
            initContainers: [{
              name: "agent",
              image: AUTOSCALER.agentImage,
              restartPolicy: "Always",
              env: [
                { name: "STARDUST_IN_CLUSTER", value: "1" },
                { name: "STARDUST_SPEC", value: "/etc/stardust/spec.yaml" },
                { name: "STARDUST_WORKDIR", value: "/work" },
                { name: "STARDUST_LISTEN", value: AUTOSCALER.address },
                { name: "NODE_EXTRA_CA_CERTS", value: "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt" },
              ],
              envFrom: [{ secretRef: { name: `${name}-credentials` } }],
              // From inside the container: the agent only listens on the loopback address, which the kubelet cannot reach.
              startupProbe: { exec: { command: ["bun", "-e", PROBE] }, periodSeconds: 5, timeoutSeconds: 5, failureThreshold: 60 },
              volumeMounts: [{ name: "spec", mountPath: "/etc/stardust" }, { name: "work", mountPath: "/work" }],
            }],
            containers: [{
              name: "cluster-autoscaler",
              image: AUTOSCALER.clusterAutoscalerImage,
              command: [
                "./cluster-autoscaler",
                "--cloud-provider=externalgrpc",
                "--cloud-config=/etc/stardust/cloud-config.yaml",
                `--namespace=${namespace}`,
                "--leader-elect=false",
                "--enforce-node-group-min-size",
              ],
              volumeMounts: [{ name: "spec", mountPath: "/etc/stardust" }],
            }],
            volumes: [{ name: "spec", configMap: { name: `${name}-spec` } }, { name: "work", emptyDir: {} }],
          },
        },
      },
    },
  ];
}
