import { readFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { AUTOSCALER } from "./autoscaler.js";
import type { Kubectl } from "./ingress.js";
import type { Endpoint } from "./monitor/check.js";
import { hostOf as mysqlHost } from "./mysql.js";
import { logsManifests, logsMissing, removeLogs } from "./telemetry-logs.js";
import { secretOf as redisSecret } from "./redis.js";
import { SpecError, type Spec } from "./spec.js";
import { telemetryKeys, type Witness } from "./witness/spec.js";

/**
 * Telemetry of a cluster (docs/telemetry.md): what it runs to send its
 * metrics to a witness that keeps them (witness/telemetry.ts). vmagent
 * scrapes every 30 seconds node-exporter (CPU, memory, disk and network of
 * each node), the kubelets (CPU and memory of each container, use of each
 * volume), kube-state-metrics (restarts, pods that do not run), PostgreSQL's
 * own metrics, one exporter per MySQL and Redis, the pods that ask for it
 * with the prometheus.io/scrape annotation and those with a container port
 * named metrics; it sends them with the key that only writes, and keeps them
 * on its disk while the witness does not answer. A watcher in the cluster
 * adds and removes the exporters as the databases come and go. When the witness
 * keeps logs, Vector sends every pod's too (telemetry-logs.ts).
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
  /** Runs from the agent image and keeps an exporter next to each MySQL and Redis. */
  watcher: "stardust-exporters",
  watchIntervalMs: 30_000,
};

/** What platform.telemetry turns on, besides what is always there. */
export interface TelemetrySwitches {
  metricsPorts: boolean;
  exporters: boolean;
  /** The logs of the pods: when the cluster's spec does not turn them off and the witness keeps them. */
  logs: boolean;
}

const ALL_ON: TelemetrySwitches = { metricsPorts: true, exporters: true, logs: true };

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

const podLabels = [
  { source_labels: ["__meta_kubernetes_namespace"], target_label: "namespace" },
  { source_labels: ["__meta_kubernetes_pod_name"], target_label: "pod" },
];

/**
 * Any pod with a container port named metrics, as the databases' are found,
 * without annotations: the ones that have them are the apps job's, and
 * prometheus.io/scrape: "false" keeps a pod out.
 */
const metricsPortsJob = (): Obj => ({
  job_name: "metrics-ports",
  kubernetes_sd_configs: [{ role: "pod" }],
  relabel_configs: [
    { source_labels: ["__meta_kubernetes_pod_container_port_name"], regex: "metrics", action: "keep" },
    { source_labels: ["__meta_kubernetes_pod_annotation_prometheus_io_scrape"], regex: "true|false", action: "drop" },
    // These namespaces have jobs of their own.
    { source_labels: ["__meta_kubernetes_namespace"], regex: `${namespace}|${TELEMETRY.databases}`, action: "drop" },
    ...podLabels,
  ],
});

/** What vmagent scrapes. */
export function scrapeConfig(switches: TelemetrySwitches = ALL_ON): Obj {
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
          ...podLabels,
        ],
      },
      ...(switches.metricsPorts ? [metricsPortsJob()] : []),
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

/**
 * vmagent and kube-state-metrics may run on the control plane, and leave a
 * node that stopped answering after 30 s instead of 5 minutes: with the only
 * worker down they kept nothing running, the cluster sent nothing, and no
 * alert could say why (seen on 2026-12-08).
 */
const keepReporting = {
  tolerations: [
    { key: "node-role.kubernetes.io/control-plane", operator: "Exists", effect: "NoSchedule" },
    ...["node.kubernetes.io/not-ready", "node.kubernetes.io/unreachable"].map((key) => ({ key, operator: "Exists", effect: "NoExecute", tolerationSeconds: 30 })),
  ],
};

function vmagent(cluster: string, witness: Endpoint, switches: TelemetrySwitches): Obj[] {
  const selector = { "app.kubernetes.io/name": "vmagent" };
  return [
    ...clusterRole("vmagent", [
      { apiGroups: [""], resources: ["nodes", "nodes/metrics", "pods", "services", "endpoints"], verbs: watch },
      { nonResourceURLs: ["/metrics", "/metrics/cadvisor"], verbs: ["get"] },
    ]),
    { apiVersion: "v1", kind: "ConfigMap", metadata: meta("vmagent"), data: { "scrape.yaml": YAML.stringify(scrapeConfig(switches)), "ca.crt": witness.ca } },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata: meta("vmagent", namespace, selector),
      spec: {
        replicas: 1, selector: { matchLabels: selector },
        template: {
          metadata: { labels: { ...labels, ...selector } },
          spec: {
            serviceAccountName: "vmagent",
            ...keepReporting,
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
            ...keepReporting,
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

/** Everything telemetry puts in the cluster, but the exporters and their watcher. */
export function telemetryManifests(cluster: string, witness: Endpoint, ingestKey: string, switches: TelemetrySwitches = ALL_ON): Obj[] {
  return [
    // node-exporter reads the node's root, which baseline does not allow.
    { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { ...labels, "pod-security.kubernetes.io/enforce": "privileged" } } },
    { apiVersion: "v1", kind: "Secret", metadata: meta("telemetry-key"), type: "Opaque", stringData: { ingest: ingestKey } },
    ...vmagent(cluster, witness, switches),
    nodeExporter(),
    ...kubeStateMetrics(),
    ...(switches.logs ? logsManifests(namespace, cluster, witness) : []),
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

type Listed = { name: string; labels: Record<string, string> };

/** The names and labels of a list, as kubectl and the Kubernetes API give it. */
const itemsOf = (raw: string): Listed[] => {
  if (!raw.trim()) return [];
  // SAFETY: the body of a list of the Kubernetes API.
  return ((JSON.parse(raw) as { items?: { metadata: { name: string; labels?: Record<string, string> } }[] }).items ?? []).map((i) => ({ name: i.metadata.name, labels: i.metadata.labels ?? {} }));
};

const listOf = async (run: Kubectl, args: string[]): Promise<Listed[]> => itemsOf(await run(["get", ...args, "--ignore-not-found", "-o", "json"]));

/** The MySQL and Redis among these statefulsets, as the platform made them: from the spec or not, copies of a standby too. */
const watchedOf = (sets: Listed[]): Watched[] =>
  sets.flatMap((s): Watched[] => (s.labels["stardust.dev/mysql"] ? [{ engine: "mysql", name: s.name }] : s.labels["stardust.dev/redis"] ? [{ engine: "redis", name: s.name }] : []));

const watched = async (run: Kubectl): Promise<Watched[]> => watchedOf(await listOf(run, ["statefulsets", "-n", TELEMETRY.databases]));

/**
 * What the watcher changes, from the statefulsets and the exporters of the
 * databases' namespace (JSON lists): the exporters to create, and the names of
 * those whose database is gone. One that exists is left as it is: apply updates it.
 */
export function exporterChanges(statefulsets: string, exporters: string): { create: Obj[]; remove: string[] } {
  const dbs = watchedOf(itemsOf(statefulsets));
  const have = new Set(itemsOf(exporters).map((d) => d.name));
  const want = new Set(dbs.map((d) => `${d.name}-exporter`));
  return {
    create: dbs.filter((d) => !have.has(`${d.name}-exporter`)).map(exporter),
    remove: [...have].filter((name) => !want.has(name)),
  };
}

/**
 * The watcher of the exporters: it may only list the statefulsets of the
 * databases' namespace and make or delete deployments there, never read its
 * secrets. The namespace is the one the databases make, so it can be bound
 * before there is any.
 */
export function watcherManifests(): Obj[] {
  const name = TELEMETRY.watcher;
  const selector = { "app.kubernetes.io/name": name };
  const rbac = "rbac.authorization.k8s.io";
  const inDatabases = { name, namespace: TELEMETRY.databases, labels };
  return [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: TELEMETRY.databases, labels: { ...labels, "pod-security.kubernetes.io/enforce": "baseline" } } },
    { apiVersion: "v1", kind: "ServiceAccount", metadata: meta(name) },
    {
      apiVersion: `${rbac}/v1`, kind: "Role", metadata: inDatabases,
      rules: [
        { apiGroups: ["apps"], resources: ["statefulsets"], verbs: ["list"] },
        { apiGroups: ["apps"], resources: ["deployments"], verbs: ["list", "create", "delete"] },
      ],
    },
    { apiVersion: `${rbac}/v1`, kind: "RoleBinding", metadata: inDatabases, roleRef: { apiGroup: rbac, kind: "Role", name }, subjects: [{ kind: "ServiceAccount", name, namespace }] },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata: meta(name, namespace, selector),
      spec: {
        replicas: 1, strategy: { type: "Recreate" }, selector: { matchLabels: selector },
        template: {
          metadata: { labels: { ...labels, ...selector } },
          spec: {
            serviceAccountName: name,
            securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: "watcher", image: AUTOSCALER.agentImage,
              command: ["tini", "--", "bun", "src/exporters-main.ts"],
              env: [{ name: "NODE_EXTRA_CA_CERTS", value: `${SA}/ca.crt` }],
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "128Mi" } },
            }],
          },
        },
      },
    },
  ];
}

/** Takes the watcher out first, so it does not put back the exporters being deleted. */
async function removeExporters(run: Kubectl): Promise<void> {
  await run(["delete", "deployment", TELEMETRY.watcher, "-n", namespace, "--ignore-not-found"]);
  await run(["delete", "rolebinding,role", TELEMETRY.watcher, "-n", TELEMETRY.databases, "--ignore-not-found"]);
  await run(["delete", "deployment", "-n", TELEMETRY.databases, "-l", TELEMETRY.exporterLabel, "--ignore-not-found"]);
}

/** Applies the exporters of these databases and deletes the others, or all of them when they are off. */
async function syncExporters(run: Kubectl, dbs: Watched[] | undefined): Promise<void> {
  if (!dbs) return removeExporters(run);
  const keep = new Set(dbs.map((d) => `${d.name}-exporter`));
  const old = (await listOf(run, ["deployments", "-n", TELEMETRY.databases, "-l", TELEMETRY.exporterLabel])).filter((d) => !keep.has(d.name));
  if (old.length) await run(["delete", "deployment", ...old.map((d) => d.name), "-n", TELEMETRY.databases, "--ignore-not-found"]);
}

const switchesOf = (spec: Spec, w: Witness): TelemetrySwitches => {
  const t = { ...ALL_ON, ...spec.platform?.telemetry };
  return { metricsPorts: t.metricsPorts, exporters: t.exporters, logs: t.logs && Boolean(w.telemetry?.logs) };
};

export interface TelemetryOptions {
  /** The witness's address and certificate. */
  endpoint: Endpoint;
  password: string;
  log?: (message: string) => void;
}

/** Installs or updates telemetry, and an exporter per MySQL and Redis; removes those of databases that are gone. */
/**
 * node-exporter on every node, or what is missing: a node that is down never
 * runs it, and that must not fail the apply that may be needed to recover
 * (it waited 5 minutes and failed with a worker powered off, 2026-12-08).
 */
async function nodeExporterMissing(run: Kubectl): Promise<string> {
  try {
    await run(["rollout", "status", "daemonset/node-exporter", "-n", namespace, "--timeout=2m"]);
    return "";
  } catch {
    return " node-exporter does not run on every node yet (a node that is down or still joining); its metrics come when it does.";
  }
}

export async function installTelemetry(spec: Spec, w: Witness, run: Kubectl, opts: TelemetryOptions): Promise<string[]> {
  const log = opts.log ?? (() => {});
  log(`Sending the metrics to witness '${w.name}'`);
  const switches = switchesOf(spec, w);
  const dbs = switches.exporters ? await watched(run) : undefined;
  const items = [...telemetryManifests(spec.name, opts.endpoint, telemetryKeys(opts.password).ingest, switches), ...(dbs ? [...watcherManifests(), ...dbs.map(exporter)] : [])];
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
  await syncExporters(run, dbs);
  if (!switches.logs) await removeLogs(run, namespace);
  for (const d of ["vmagent", "kube-state-metrics"]) await run(["rollout", "status", `deployment/${d}`, "-n", namespace, "--timeout=5m"]);
  const missing = (await nodeExporterMissing(run)) + (switches.logs ? await logsMissing(run, namespace) : "");
  const exporters = !dbs ? ", without exporters for the databases" : dbs.length ? `, with exporters for ${dbs.map((d) => d.name).join(", ")}` : "";
  const logs = switches.logs ? ", with the logs of every pod" : "";
  return [`Telemetry: sent to witness '${w.name}' (${opts.endpoint.url})${exporters}${logs}.${missing}`];
}

/** Takes telemetry out of the cluster: the metrics already sent stay on the witness. */
export async function removeTelemetry(run: Kubectl): Promise<string[]> {
  if (!(await run(["get", "namespace", namespace, "--ignore-not-found", "-o", "name"])).trim()) return [];
  await removeExporters(run);
  await run(["delete", "clusterrolebinding,clusterrole", "stardust-vmagent", "stardust-kube-state-metrics", "stardust-vector", "--ignore-not-found"]);
  await run(["delete", "namespace", namespace, "--ignore-not-found", "--wait=false"]);
  return ["Telemetry: removed from the cluster, as the spec no longer has it. The metrics and logs it sent stay on the witness."];
}
