import { readFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import type { Kubectl } from "./ingress.js";
import type { Endpoint } from "./monitor/check.js";
import { hostOf as mysqlHost } from "./mysql.js";
import { secretOf as redisSecret } from "./redis.js";
import { SpecError, type Spec } from "./spec.js";
import { telemetryKeys, type Witness } from "./witness/spec.js";

/**
 * Telemetry of a cluster (docs/telemetria.md): what it runs to send its
 * metrics to a witness that keeps them (witness/telemetry.ts). vmagent
 * scrapes every 30 seconds node-exporter (CPU, memory, disk and network of
 * each node), the kubelets (CPU and memory of each container, use of each
 * volume), kube-state-metrics (restarts, pods that do not run), PostgreSQL's
 * own metrics, one exporter per MySQL and Redis, and the pods that ask for it
 * with the prometheus.io/scrape annotation; it sends them with the key that
 * only writes, and keeps them on its disk while the witness does not answer.
 */

type Obj = Record<string, unknown>;

export const TELEMETRY = {
  namespace: "stardust-telemetry",
  vmagent: "docker.io/victoriametrics/vmagent:v1.157.0@sha256:cd0b125ac86821cbd6a020fc048908b2fc138d2ac121485c621a40ee63c93070",
  nodeExporter: "quay.io/prometheus/node-exporter:v1.13.1@sha256:011e2d12c5bff759b90804bda642664775d7b4b127bf5148539bb82d3f590bb7",
  kubeStateMetrics: "registry.k8s.io/kube-state-metrics/kube-state-metrics:v2.20.0@sha256:42cfe3723a5f058171c627537fb57a3ea0f26e4380fa18555a95cb1a1b4cfc5b",
  mysqlExporter: "quay.io/prometheus/mysqld-exporter:v0.21.0@sha256:afad0c59a154fea24ca5ea0e6f95f2b0b168601b111266963dc8a347715b5318",
  redisExporter: "docker.io/oliver006/redis_exporter:v1.99.0@sha256:2c0cdc2452096b5af460d870e72fa6ee2ebb971780f443a616885685d2c0ebad",
  /** The namespace of the databases, where their exporters read their secrets. */
  databases: "databases",
  exporterLabel: "stardust.dev/exporter",
};

const { namespace } = TELEMETRY;
const labels = { "app.kubernetes.io/managed-by": "stardust" };
const meta = (name: string, ns = namespace, extra: Record<string, string> = {}) => ({ name, namespace: ns, labels: { ...labels, ...extra } });
const SA = "/var/run/secrets/kubernetes.io/serviceaccount";
const restricted = { runAsNonRoot: true, runAsUser: 65534, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, readOnlyRootFilesystem: true, seccompProfile: { type: "RuntimeDefault" } };

/** Only the metrics of containers the dashboard and the agent read: the kubelet has many more. */
const CADVISOR_KEEP = "container_(cpu_usage_seconds_total|memory_working_set_bytes|cpu_cfs_(throttled_)?periods_total|network_(receive|transmit)_bytes_total|oom_events_total)";

const kubelet = (job: string, metricsPath: string, keep?: string): Obj => ({
  job_name: job, scheme: "https", metrics_path: metricsPath,
  bearer_token_file: `${SA}/token`, tls_config: { ca_file: `${SA}/ca.crt` },
  kubernetes_sd_configs: [{ role: "node" }],
  relabel_configs: [{ source_labels: ["__meta_kubernetes_node_name"], target_label: "instance" }],
  ...(keep ? { metric_relabel_configs: [{ source_labels: ["__name__"], regex: keep, action: "keep" }] } : {}),
});

/** What vmagent scrapes. */
export function scrapeConfig(): Obj {
  return {
    global: { scrape_interval: "30s", scrape_timeout: "10s" },
    scrape_configs: [
      {
        job_name: "node",
        kubernetes_sd_configs: [{ role: "pod", namespaces: { names: [namespace] } }],
        relabel_configs: [
          { source_labels: ["__meta_kubernetes_pod_label_app_kubernetes_io_name"], regex: "node-exporter", action: "keep" },
          { source_labels: ["__meta_kubernetes_pod_node_name"], target_label: "instance" },
        ],
      },
      kubelet("kubelet", "/metrics", "kubelet_volume_stats_(used|capacity|available)_bytes|kubelet_running_pods"),
      kubelet("cadvisor", "/metrics/cadvisor", CADVISOR_KEEP),
      { job_name: "kube-state-metrics", static_configs: [{ targets: [`kube-state-metrics.${namespace}.svc:8080`] }] },
      {
        // CloudNativePG's instances, and the exporters of MySQL and Redis: a port named metrics.
        job_name: "databases",
        kubernetes_sd_configs: [{ role: "pod", namespaces: { names: [TELEMETRY.databases] } }],
        relabel_configs: [
          { source_labels: ["__meta_kubernetes_pod_container_port_name"], regex: "metrics", action: "keep" },
          { source_labels: ["__meta_kubernetes_pod_label_cnpg_io_cluster", "__meta_kubernetes_pod_label_stardust_dev_database"], separator: "", target_label: "database" },
          { source_labels: ["__meta_kubernetes_pod_name"], target_label: "pod" },
        ],
      },
      {
        // An app's own metrics, when its pods ask for it as Prometheus does.
        job_name: "apps",
        kubernetes_sd_configs: [{ role: "pod" }],
        relabel_configs: [
          { source_labels: ["__meta_kubernetes_pod_annotation_prometheus_io_scrape"], regex: "true", action: "keep" },
          // One target per pod: the container port the annotation names (a pod with several ports gave duplicates).
          { source_labels: ["__meta_kubernetes_pod_annotation_prometheus_io_port", "__meta_kubernetes_pod_container_port_number"], action: "keep_if_equal" },
          { source_labels: ["__meta_kubernetes_pod_annotation_prometheus_io_path"], regex: "(.+)", target_label: "__metrics_path__" },
          { source_labels: ["__address__", "__meta_kubernetes_pod_annotation_prometheus_io_port"], regex: "([^:]+)(?::\\d+)?;(\\d+)", replacement: "$1:$2", target_label: "__address__" },
          { source_labels: ["__meta_kubernetes_namespace"], target_label: "namespace" },
          { source_labels: ["__meta_kubernetes_pod_name"], target_label: "pod" },
        ],
      },
    ],
  };
}

const clusterRole = (name: string, rules: Obj[]): Obj[] => [
  { apiVersion: "v1", kind: "ServiceAccount", metadata: meta(name) },
  { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: { name: `stardust-${name}`, labels }, rules },
  {
    apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRoleBinding", metadata: { name: `stardust-${name}`, labels },
    roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: `stardust-${name}` },
    subjects: [{ kind: "ServiceAccount", name, namespace }],
  },
];

const watch = ["get", "list", "watch"];

function vmagent(cluster: string, witness: Endpoint): Obj[] {
  const selector = { "app.kubernetes.io/name": "vmagent" };
  return [
    ...clusterRole("vmagent", [
      { apiGroups: [""], resources: ["nodes", "nodes/metrics", "pods", "services", "endpoints"], verbs: watch },
      { nonResourceURLs: ["/metrics", "/metrics/cadvisor"], verbs: ["get"] },
    ]),
    { apiVersion: "v1", kind: "ConfigMap", metadata: meta("vmagent"), data: { "scrape.yaml": YAML.stringify(scrapeConfig()), "ca.crt": witness.ca } },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata: meta("vmagent", namespace, selector),
      spec: {
        replicas: 1, selector: { matchLabels: selector },
        template: {
          metadata: { labels: { ...labels, ...selector } },
          spec: {
            serviceAccountName: "vmagent",
            securityContext: { fsGroup: 65534 },
            containers: [{
              name: "vmagent", image: TELEMETRY.vmagent,
              args: [
                "-promscrape.config=/config/scrape.yaml",
                `-remoteWrite.url=${witness.url}/api/v1/write`,
                "-remoteWrite.bearerTokenFile=/key/ingest",
                "-remoteWrite.tlsCAFile=/config/ca.crt",
                `-remoteWrite.label=cluster=${cluster}`,
                "-remoteWrite.tmpDataPath=/buffer",
                // While the witness does not answer, up to this much waits on the disk; the oldest goes first. vmagent takes no less than about 512 MiB.
                "-remoteWrite.maxDiskUsagePerURL=520MiB",
              ],
              ports: [{ name: "http", containerPort: 8429 }],
              resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "256Mi" } },
              securityContext: restricted,
              volumeMounts: [{ name: "config", mountPath: "/config" }, { name: "key", mountPath: "/key" }, { name: "buffer", mountPath: "/buffer" }],
            }],
            volumes: [
              { name: "config", configMap: { name: "vmagent" } },
              { name: "key", secret: { secretName: "telemetry-key" } },
              { name: "buffer", emptyDir: { sizeLimit: "640Mi" } },
            ],
          },
        },
      },
    },
  ];
}

function nodeExporter(): Obj {
  const selector = { "app.kubernetes.io/name": "node-exporter" };
  return {
    apiVersion: "apps/v1", kind: "DaemonSet", metadata: meta("node-exporter", namespace, selector),
    spec: {
      selector: { matchLabels: selector },
      template: {
        metadata: { labels: { ...labels, ...selector } },
        spec: {
          // The node's own network and processes, read from its root mounted read-only.
          hostNetwork: true, hostPID: true,
          tolerations: [{ operator: "Exists" }],
          containers: [{
            name: "node-exporter", image: TELEMETRY.nodeExporter,
            args: ["--path.rootfs=/host", "--web.listen-address=:9100", "--collector.filesystem.mount-points-exclude=^/(dev|proc|sys|run|host/(dev|proc|sys|run|var/lib/kubelet/pods))($|/)"],
            ports: [{ name: "metrics", containerPort: 9100 }],
            resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { memory: "64Mi" } },
            securityContext: { ...restricted, runAsUser: 65534 },
            volumeMounts: [{ name: "root", mountPath: "/host", readOnly: true, mountPropagation: "HostToContainer" }],
          }],
          volumes: [{ name: "root", hostPath: { path: "/" } }],
        },
      },
    },
  };
}

/** Which kinds it reports: not secrets nor config maps, which it has no need to list. */
const KSM_RESOURCES = ["pods", "nodes", "deployments", "statefulsets", "daemonsets", "replicasets", "jobs", "cronjobs", "persistentvolumeclaims", "persistentvolumes", "namespaces", "horizontalpodautoscalers"];

function kubeStateMetrics(): Obj[] {
  const selector = { "app.kubernetes.io/name": "kube-state-metrics" };
  return [
    ...clusterRole("kube-state-metrics", [
      { apiGroups: [""], resources: ["pods", "nodes", "persistentvolumeclaims", "persistentvolumes", "namespaces"], verbs: ["list", "watch"] },
      { apiGroups: ["apps"], resources: ["deployments", "statefulsets", "daemonsets", "replicasets"], verbs: ["list", "watch"] },
      { apiGroups: ["batch"], resources: ["jobs", "cronjobs"], verbs: ["list", "watch"] },
      { apiGroups: ["autoscaling"], resources: ["horizontalpodautoscalers"], verbs: ["list", "watch"] },
    ]),
    { apiVersion: "v1", kind: "Service", metadata: meta("kube-state-metrics", namespace, selector), spec: { selector, ports: [{ name: "http", port: 8080 }] } },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata: meta("kube-state-metrics", namespace, selector),
      spec: {
        replicas: 1, selector: { matchLabels: selector },
        template: {
          metadata: { labels: { ...labels, ...selector } },
          spec: {
            serviceAccountName: "kube-state-metrics",
            containers: [{
              name: "kube-state-metrics", image: TELEMETRY.kubeStateMetrics,
              args: [`--resources=${KSM_RESOURCES.join(",")}`, "--port=8080", "--telemetry-port=8081"],
              ports: [{ name: "http", containerPort: 8080 }],
              resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "128Mi" } },
              securityContext: restricted,
            }],
          },
        },
      },
    },
  ];
}

/** A database the exporters can watch. */
export interface Watched {
  engine: "mysql" | "redis";
  name: string;
}

/** One exporter, next to the database it reads with the password of its secret. Changing it never restarts the database. */
export function exporter(db: Watched): Obj {
  const name = `${db.name}-exporter`;
  const selector = { [TELEMETRY.exporterLabel]: db.engine, "stardust.dev/database": db.name };
  const mysql = db.engine === "mysql";
  const container = mysql
    ? {
      name: "exporter", image: TELEMETRY.mysqlExporter,
      // root, as the dumps of mysql.ts: the secret of the database has no other user.
      args: [`--mysqld.address=${mysqlHost(db.name)}:3306`, "--mysqld.username=root"],
      env: [{ name: "MYSQLD_EXPORTER_PASSWORD", valueFrom: { secretKeyRef: { name: `${db.name}-app`, key: "root-password" } } }],
      ports: [{ name: "metrics", containerPort: 9104 }],
    }
    : {
      name: "exporter", image: TELEMETRY.redisExporter,
      env: [
        { name: "REDIS_ADDR", value: `redis://${db.name}.${TELEMETRY.databases}.svc.cluster.local:6379` },
        { name: "REDIS_PASSWORD", valueFrom: { secretKeyRef: { name: redisSecret(db.name), key: "password" } } },
      ],
      ports: [{ name: "metrics", containerPort: 9121 }],
    };
  return {
    apiVersion: "apps/v1", kind: "Deployment", metadata: meta(name, TELEMETRY.databases, selector),
    spec: {
      replicas: 1, selector: { matchLabels: selector },
      template: {
        metadata: { labels: { ...labels, ...selector } },
        spec: {
          automountServiceAccountToken: false,
          containers: [{ ...container, resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { memory: "64Mi" } }, securityContext: restricted }],
        },
      },
    },
  };
}

/** Everything telemetry puts in the cluster, but the exporters. */
export function telemetryManifests(cluster: string, witness: Endpoint, ingestKey: string): Obj[] {
  return [
    // node-exporter reads the node's root, which baseline does not allow.
    { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { ...labels, "pod-security.kubernetes.io/enforce": "privileged" } } },
    { apiVersion: "v1", kind: "Secret", metadata: meta("telemetry-key"), type: "Opaque", stringData: { ingest: ingestKey } },
    ...vmagent(cluster, witness),
    nodeExporter(),
    ...kubeStateMetrics(),
  ];
}

/** The witness of platform.telemetry, read from the folder of the cluster's spec. */
export async function telemetryWitness(spec: Spec, baseDir: string): Promise<Witness> {
  const file = spec.platform?.telemetry?.witness;
  if (!file) throw new SpecError("The spec has no platform.telemetry.");
  const { parseWitness } = await import("./witness/spec.js");
  const w = parseWitness(await readFile(path.resolve(baseDir, file), "utf8").catch(() => {
    throw new SpecError(`platform.telemetry names ${file}, which is not there next to the spec.`);
  }));
  if (!w.telemetry) throw new SpecError(`Witness '${w.name}' (${file}) keeps no telemetry: add telemetry: {} to its spec, then plan and apply it.`);
  return w;
}

const listOf = async (run: Kubectl, args: string[]): Promise<{ name: string; labels: Record<string, string> }[]> => {
  const raw = await run(["get", ...args, "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) return [];
  return ((JSON.parse(raw) as { items?: { metadata: { name: string; labels?: Record<string, string> } }[] }).items ?? []).map((i) => ({ name: i.metadata.name, labels: i.metadata.labels ?? {} }));
};

/** The MySQL and Redis of the cluster, as the platform made them: from the spec or not, copies of a standby too. */
async function watched(run: Kubectl): Promise<Watched[]> {
  const sets = await listOf(run, ["statefulsets", "-n", TELEMETRY.databases]);
  return sets.flatMap((s): Watched[] => (s.labels["stardust.dev/mysql"] ? [{ engine: "mysql", name: s.name }] : s.labels["stardust.dev/redis"] ? [{ engine: "redis", name: s.name }] : []));
}

export interface TelemetryOptions {
  /** The witness's address and certificate. */
  endpoint: Endpoint;
  password: string;
  log?: (message: string) => void;
}

/** Installs or updates telemetry, and an exporter per MySQL and Redis; removes those of databases that are gone. */
export async function installTelemetry(spec: Spec, w: Witness, run: Kubectl, opts: TelemetryOptions): Promise<string[]> {
  const log = opts.log ?? (() => {});
  log(`Sending the metrics to witness '${w.name}'`);
  const dbs = await watched(run);
  const items = [...telemetryManifests(spec.name, opts.endpoint, telemetryKeys(opts.password).ingest), ...dbs.map(exporter)];
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
  const keep = new Set(dbs.map((d) => `${d.name}-exporter`));
  const old = (await listOf(run, ["deployments", "-n", TELEMETRY.databases, "-l", TELEMETRY.exporterLabel])).filter((d) => !keep.has(d.name));
  if (old.length) await run(["delete", "deployment", ...old.map((d) => d.name), "-n", TELEMETRY.databases, "--ignore-not-found"]);
  for (const d of ["vmagent", "kube-state-metrics"]) await run(["rollout", "status", `deployment/${d}`, "-n", namespace, "--timeout=5m"]);
  await run(["rollout", "status", "daemonset/node-exporter", "-n", namespace, "--timeout=5m"]);
  return [`Telemetry: sent to witness '${w.name}' (${opts.endpoint.url})${dbs.length ? `, with exporters for ${dbs.map((d) => d.name).join(", ")}` : ""}.`];
}

/** Takes telemetry out of the cluster: the metrics already sent stay on the witness. */
export async function removeTelemetry(run: Kubectl): Promise<string[]> {
  if (!(await run(["get", "namespace", namespace, "--ignore-not-found", "-o", "name"])).trim()) return [];
  await run(["delete", "deployment", "-n", TELEMETRY.databases, "-l", TELEMETRY.exporterLabel, "--ignore-not-found"]);
  await run(["delete", "clusterrolebinding,clusterrole", "stardust-vmagent", "stardust-kube-state-metrics", "--ignore-not-found"]);
  await run(["delete", "namespace", namespace, "--ignore-not-found", "--wait=false"]);
  return ["Telemetry: removed from the cluster, as the spec no longer has it. The metrics it sent stay on the witness."];
}
