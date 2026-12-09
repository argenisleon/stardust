import { createHash } from "node:crypto";
import YAML from "yaml";
import type { Kubectl } from "./ingress.js";
import type { Endpoint } from "./monitor/check.js";
import { REDACTED, REDACTIONS } from "./redact.js";

/**
 * The logs of a cluster's pods, sent to the witness that keeps them in VictoriaLogs (docs/telemetry.md).
 * Vector runs on every node and tails every container's log, takes the secrets out of each line
 * (redact.ts) and sends the lines with the key that only writes. While the witness does not answer,
 * up to 512 MiB wait on the node's disk, as vmagent keeps the metrics.
 *
 * Why Vector, and not VictoriaLogs' own vlagent: vlagent tails Kubernetes pods well and buffers on
 * disk, but it cannot change the text of a line, so the secrets would leave the cluster and could
 * only be hidden when read. Vector's kubernetes_logs is stable, and its remap rewrites each line
 * before it is sent. Fluent Bit could too, through Lua patterns, which are not regular expressions.
 */

type Obj = Record<string, unknown>;

export const LOGS = {
  vector: "docker.io/timberio/vector:0.63.0-distroless-libc@sha256:5f46b23416108245581f8b87550ca1c1b23be78fb7dac9c4f51207ad03afc904",
  name: "vector",
  /** On each node, so neither the place it read up to nor the lines still to send are lost when its pod is replaced. */
  hostData: "/var/lib/stardust-vector",
  /** VictoriaLogs' streams: the lines of one container of one pod. */
  streamFields: ["cluster", "namespace", "pod", "container"],
};

/** The label of the pods of a stardust app (apps.ts), kept as the line's app. */
const APP_LABEL = "stardust.dev/app";

/** The VRL that shapes each line: the fields VictoriaLogs keeps, and the secrets out of its text. */
function remap(cluster: string): string {
  const redactions = REDACTIONS.map((r) => `msg = replace_with(msg, r'(?i)${r.pattern}') -> |m| { string!(m.captures[0]) + "${r.between ?? ""}${REDACTED}${r.after ?? ""}" }`);
  return [
    "k = object(.kubernetes) ?? {}",
    "msg = to_string(.message) ?? \"\"",
    ...redactions,
    ". = {",
    '  "_time": .timestamp,',
    '  "_msg": msg,',
    `  "cluster": "${cluster}",`,
    '  "namespace": k.pod_namespace,',
    '  "pod": k.pod_name,',
    '  "container": k.container_name,',
    `  "app": get(k, ["pod_labels", "${APP_LABEL}"]) ?? null,`,
    '  "node": k.pod_node_name,',
    '  "stream": .stream,',
    "}",
    "",
  ].join("\n");
}

/** Vector's configuration: every pod's logs but its own, shaped, to the witness. */
export function vectorConfig(cluster: string, witness: Endpoint): Obj {
  const query = `_stream_fields=${LOGS.streamFields.join(",")}&_msg_field=_msg&_time_field=_time`;
  return {
    data_dir: "/data",
    api: { enabled: false },
    // The key, from the file of its secret: Vector 0.63 sent "${...}" as it is, not the variable (seen on 2026-12-09).
    secret: { telemetry: { type: "directory", path: "/key" } },
    sources: {
      // New files every 5 s, not 60: a pod deleted within a minute of starting was never read, and after a restart Vector began up to a minute late (seen on 2026-12-09).
      pods: { type: "kubernetes_logs", extra_label_selector: `app.kubernetes.io/name!=${LOGS.name}`, glob_minimum_cooldown_ms: 5000 },
    },
    transforms: { redacted: { type: "remap", inputs: ["pods"], source: remap(cluster) } },
    sinks: {
      witness: {
        type: "http", inputs: ["redacted"], method: "post",
        uri: `${witness.url}/insert/jsonline?${query}`,
        encoding: { codec: "json" }, framing: { method: "newline_delimited" }, compression: "gzip",
        auth: { strategy: "bearer", token: "SECRET[telemetry.ingest]" },
        tls: { ca_file: "/config/ca.crt" },
        batch: { max_bytes: 4_000_000, timeout_secs: 5 },
        // Vector's disk buffer keeps what came first: past 512 MiB the newest lines are dropped.
        buffer: { type: "disk", max_size: 536_870_912, when_full: "drop_newest" },
      },
    },
  };
}

const labels = { "app.kubernetes.io/managed-by": "stardust" };

function rbac(namespace: string): Obj[] {
  const name = `stardust-${LOGS.name}`;
  const rbacGroup = "rbac.authorization.k8s.io";
  return [
    { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: LOGS.name, namespace, labels } },
    { apiVersion: `${rbacGroup}/v1`, kind: "ClusterRole", metadata: { name, labels }, rules: [{ apiGroups: [""], resources: ["pods", "namespaces", "nodes"], verbs: ["get", "list", "watch"] }] },
    {
      apiVersion: `${rbacGroup}/v1`, kind: "ClusterRoleBinding", metadata: { name, labels },
      roleRef: { apiGroup: rbacGroup, kind: "ClusterRole", name }, subjects: [{ kind: "ServiceAccount", name: LOGS.name, namespace }],
    },
  ];
}

/**
 * Vector on every node, the control plane too. Root, to read the logs the kubelet writes as root, but
 * with no capabilities and its own filesystem read-only: it writes only its folder of the node.
 */
function daemonSet(namespace: string, configDigest: string): Obj {
  const selector = { "app.kubernetes.io/name": LOGS.name };
  return {
    apiVersion: "apps/v1", kind: "DaemonSet", metadata: { name: LOGS.name, namespace, labels: { ...labels, ...selector } },
    spec: {
      selector: { matchLabels: selector },
      template: {
        // A new configuration restarts it.
        metadata: { labels: { ...labels, ...selector }, annotations: { "stardust.dev/config": configDigest } },
        spec: {
          serviceAccountName: LOGS.name,
          tolerations: [{ operator: "Exists" }],
          containers: [{
            name: "vector", image: LOGS.vector,
            args: ["--config", "/config/vector.yaml"],
            env: [
              { name: "VECTOR_SELF_NODE_NAME", valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } } },
              { name: "VECTOR_LOG", value: "warn" },
            ],
            resources: { requests: { cpu: "20m", memory: "64Mi" }, limits: { memory: "256Mi" } },
            securityContext: { runAsUser: 0, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } },
            volumeMounts: [
              { name: "config", mountPath: "/config", readOnly: true },
              { name: "key", mountPath: "/key", readOnly: true },
              { name: "pods", mountPath: "/var/log/pods", readOnly: true },
              { name: "data", mountPath: "/data" },
            ],
          }],
          volumes: [
            { name: "config", configMap: { name: LOGS.name } },
            { name: "key", secret: { secretName: "telemetry-key", items: [{ key: "ingest", path: "ingest" }] } },
            { name: "pods", hostPath: { path: "/var/log/pods" } },
            { name: "data", hostPath: { path: LOGS.hostData, type: "DirectoryOrCreate" } },
          ],
        },
      },
    },
  };
}

/** Everything the logs put in the telemetry namespace, which telemetryManifests makes. */
export function logsManifests(namespace: string, cluster: string, witness: Endpoint): Obj[] {
  const config = YAML.stringify(vectorConfig(cluster, witness));
  const digest = createHash("sha256").update(config + witness.ca).digest("hex").slice(0, 16);
  return [
    ...rbac(namespace),
    { apiVersion: "v1", kind: "ConfigMap", metadata: { name: LOGS.name, namespace, labels }, data: { "vector.yaml": config, "ca.crt": witness.ca } },
    daemonSet(namespace, digest),
  ];
}

/** Takes the logs out of the cluster; the lines already sent stay on the witness. */
export async function removeLogs(run: Kubectl, namespace: string): Promise<void> {
  await run(["delete", "daemonset,configmap,serviceaccount", LOGS.name, "-n", namespace, "--ignore-not-found"]);
  await run(["delete", "clusterrolebinding,clusterrole", `stardust-${LOGS.name}`, "--ignore-not-found"]);
}

/**
 * Vector on every node, or what is missing, as node-exporter: a node that is down never runs it, and
 * that must not fail the apply that may be needed to recover.
 */
export async function logsMissing(run: Kubectl, namespace: string): Promise<string> {
  try {
    await run(["rollout", "status", `daemonset/${LOGS.name}`, "-n", namespace, "--timeout=2m"]);
    return "";
  } catch {
    return " Vector does not run on every node yet (a node that is down or still joining); its logs come when it does.";
  }
}
