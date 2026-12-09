import type { Witness } from "./spec.js";
import { alertRules } from "./alerts.js";

/**
 * Telemetry on the witness (docs/telemetry.md): VictoriaMetrics keeps the
 * metrics the clusters send, VictoriaLogs the logs of their pods, Grafana
 * shows both. Both listen on the machine
 * alone; the witness's server (server.ts) is the only way in, on port 443,
 * with one key to send metrics and another to read them. Their data lives on
 * a volume of its own, so replacing the machine keeps it.
 */

/** Releases, checked against their published digests. */
export const TELEMETRY_RELEASES = {
  victoriaMetrics: {
    version: "1.157.0",
    url: "https://github.com/VictoriaMetrics/VictoriaMetrics/releases/download/v1.157.0/victoria-metrics-linux-amd64-v1.157.0.tar.gz",
    sha256: "7b31192da6cf805b8b9244a904b022948e8022a067a822c30cb9f94600d0c387",
  },
  victoriaLogs: {
    version: "1.55.0",
    url: "https://github.com/VictoriaMetrics/VictoriaLogs/releases/download/v1.55.0/victoria-logs-linux-amd64-v1.55.0.tar.gz",
    sha256: "de97e0adeca3514fb6f71e8cbdd60a81736a2352734d237c7393e160eda68111",
  },
  /** VictoriaLogs' data source for Grafana, signed by VictoriaMetrics, so Grafana loads it as it is. */
  logsPlugin: {
    version: "0.35.0",
    url: "https://github.com/VictoriaMetrics/victorialogs-datasource/releases/download/v0.35.0/victoriametrics-logs-datasource-v0.35.0.zip",
    sha256: "feac5315721788cb7985018c84e2d5ce777d354eac8697cbc76431e467760688",
  },
  grafana: {
    version: "13.3.2",
    url: "https://dl.grafana.com/oss/release/grafana_13.3.2_amd64.deb",
    sha256: "ab62d8122404cc7510778d4f1c8cd7e8414b95f781a7a3d13f89f07ebb9382a6",
  },
};

/** The rules of the alerts on the witness, read by its server. */
const ALERTS_FILE = "/etc/stardust-witness/alerts.json";

/** Where the volume is mounted, and the folders in it. */
const TELEMETRY_DATA = "/var/lib/stardust-telemetry";

/** The volume's name (its label on Vultr), which also names its device on DigitalOcean. */
export const volumeName = (w: Witness): string => `stardust-telemetry-${w.name}`;

/** The data source every panel reads, by a fixed id. */
const DATASOURCE = { type: "prometheus", uid: "stardust" };
const LOGS_DATASOURCE = { type: "victoriametrics-logs-datasource", uid: "stardust-logs" };

/**
 * VictoriaLogs, as VictoriaMetrics: on the machine alone, its own user and folder of the volume. It
 * never takes more than half of the volume, so the logs, which grow faster, never leave the metrics
 * without room: past that it drops its oldest days first.
 */
const vlUnit = (retention: number, disk: number) => `[Unit]
Description=VictoriaLogs for stardust telemetry
After=network-online.target
RequiresMountsFor=${TELEMETRY_DATA}

[Service]
ExecStart=/usr/local/bin/victoria-logs-prod -storageDataPath=${TELEMETRY_DATA}/vl -retentionPeriod=${retention}d -retention.maxDiskSpaceUsageBytes=${Math.floor(disk / 2)}GiB -httpListenAddr=127.0.0.1:9428 -memory.allowedPercent=20
User=victorialogs
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=${TELEMETRY_DATA}/vl
ProtectHome=yes
PrivateTmp=yes
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
`;

const vmUnit = (retention: number) => `[Unit]
Description=VictoriaMetrics for stardust telemetry
After=network-online.target
RequiresMountsFor=${TELEMETRY_DATA}

[Service]
ExecStart=/usr/local/bin/victoria-metrics-prod -storageDataPath=${TELEMETRY_DATA}/vm -retentionPeriod=${retention}d -httpListenAddr=127.0.0.1:8428 -memory.allowedPercent=40
User=victoriametrics
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=${TELEMETRY_DATA}/vm
ProtectHome=yes
PrivateTmp=yes
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
`;

/**
 * Grafana from its package, set up by environment (% is doubled for systemd):
 * it listens on the machine alone under /grafana, and takes as its admin
 * whoever the witness's server lets through (auth proxy), so it has no login
 * page and no password to keep.
 */
const GRAFANA_DROPIN = `[Unit]
RequiresMountsFor=${TELEMETRY_DATA}

[Service]
Environment=GF_SERVER_HTTP_ADDR=127.0.0.1
Environment=GF_SERVER_HTTP_PORT=3000
Environment=GF_SERVER_ROOT_URL=%%(protocol)s://%%(domain)s/grafana/
Environment=GF_SERVER_SERVE_FROM_SUB_PATH=true
Environment=GF_PATHS_DATA=${TELEMETRY_DATA}/grafana
Environment=GF_PATHS_PROVISIONING=/etc/stardust-witness/grafana
Environment=GF_AUTH_PROXY_ENABLED=true
Environment=GF_AUTH_PROXY_HEADER_NAME=X-Stardust-User
Environment=GF_AUTH_PROXY_WHITELIST=127.0.0.1
Environment=GF_AUTH_PROXY_AUTO_SIGN_UP=false
Environment=GF_AUTH_DISABLE_LOGIN_FORM=true
Environment=GF_AUTH_ANONYMOUS_ENABLED=false
Environment=GF_ANALYTICS_REPORTING_ENABLED=false
Environment=GF_ANALYTICS_CHECK_FOR_UPDATES=false
Environment=GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES=false
Environment=GF_NEWS_NEWS_FEED_ENABLED=false
Environment=GF_LIVE_MAX_CONNECTIONS=0
Environment=GF_PLUGINS_PREINSTALL_DISABLED=true
`;

const GRAFANA_DATASOURCE = `apiVersion: 1
datasources:
  - name: stardust
    uid: ${DATASOURCE.uid}
    type: prometheus
    access: proxy
    url: http://127.0.0.1:8428
    isDefault: true
    editable: false
    jsonData:
      timeInterval: 30s
`;

const GRAFANA_LOGS_DATASOURCE = `apiVersion: 1
datasources:
  - name: stardust-logs
    uid: ${LOGS_DATASOURCE.uid}
    type: ${LOGS_DATASOURCE.type}
    access: proxy
    url: http://127.0.0.1:9428
    editable: false
`;

const GRAFANA_DASHBOARDS = `apiVersion: 1
providers:
  - name: stardust
    folder: stardust
    type: file
    allowUiUpdates: false
    options:
      path: /etc/stardust-witness/grafana/dashboards
`;

interface PanelSpec {
  title: string;
  unit: string;
  queries: [expr: string, legend: string][];
}

/** What a cluster sends, as rows of panels: the queries match the scrape jobs of telemetry.ts. */
const ROWS: [string, PanelSpec[]][] = [
  ["Nodes", [
    { title: "CPU", unit: "percent", queries: [['100 * (1 - avg by (cluster, instance) (rate(node_cpu_seconds_total{mode="idle", cluster=~"$cluster"}[5m])))', "{{cluster}} {{instance}}"]] },
    { title: "Memory", unit: "percent", queries: [['100 * (1 - node_memory_MemAvailable_bytes{cluster=~"$cluster"} / node_memory_MemTotal_bytes{cluster=~"$cluster"})', "{{cluster}} {{instance}}"]] },
    { title: "Disk", unit: "percent", queries: [['100 * (1 - node_filesystem_avail_bytes{cluster=~"$cluster", fstype=~"ext4|xfs"} / node_filesystem_size_bytes{cluster=~"$cluster", fstype=~"ext4|xfs"})', "{{cluster}} {{instance}} {{mountpoint}}"]] },
    { title: "Network", unit: "Bps", queries: [
      ['sum by (cluster, instance) (rate(node_network_receive_bytes_total{cluster=~"$cluster", device!~"lo|veth.*|cni.*|flannel.*|kubespan"}[5m]))', "{{cluster}} {{instance}} in"],
      ['-sum by (cluster, instance) (rate(node_network_transmit_bytes_total{cluster=~"$cluster", device!~"lo|veth.*|cni.*|flannel.*|kubespan"}[5m]))', "{{cluster}} {{instance}} out"],
    ] },
  ]],
  ["Pods", [
    { title: "CPU of the 10 busiest pods", unit: "cores", queries: [['topk(10, sum by (cluster, namespace, pod) (rate(container_cpu_usage_seconds_total{cluster=~"$cluster", container!=""}[5m])))', "{{namespace}}/{{pod}}"]] },
    { title: "Memory of the 10 largest pods", unit: "bytes", queries: [['topk(10, sum by (cluster, namespace, pod) (container_memory_working_set_bytes{cluster=~"$cluster", container!=""}))', "{{namespace}}/{{pod}}"]] },
    { title: "Restarts in the last hour", unit: "short", queries: [['sum by (cluster, namespace, pod) (increase(kube_pod_container_status_restarts_total{cluster=~"$cluster"}[1h])) > 0', "{{namespace}}/{{pod}}"]] },
    { title: "Disks of the volumes", unit: "percent", queries: [['100 * kubelet_volume_stats_used_bytes{cluster=~"$cluster"} / kubelet_volume_stats_capacity_bytes{cluster=~"$cluster"}', "{{namespace}}/{{persistentvolumeclaim}}"]] },
  ]],
  ["PostgreSQL", [
    { title: "Connections", unit: "short", queries: [['sum by (cluster, database, pod) (cnpg_backends_total{cluster=~"$cluster"})', "{{database}} {{pod}}"]] },
    { title: "Commits per second", unit: "ops", queries: [['sum by (cluster, database) (rate(cnpg_pg_stat_database_xact_commit{cluster=~"$cluster"}[5m]))', "{{database}}"]] },
    { title: "Replication lag", unit: "s", queries: [['max by (cluster, database, pod) (cnpg_pg_replication_lag{cluster=~"$cluster"})', "{{database}} {{pod}}"]] },
  ]],
  ["MySQL", [
    { title: "Connections", unit: "short", queries: [['mysql_global_status_threads_connected{cluster=~"$cluster"}', "{{database}}"]] },
    { title: "Queries per second", unit: "ops", queries: [['rate(mysql_global_status_queries{cluster=~"$cluster"}[5m])', "{{database}}"]] },
    { title: "Slow queries per second", unit: "ops", queries: [['rate(mysql_global_status_slow_queries{cluster=~"$cluster"}[5m])', "{{database}}"]] },
  ]],
  ["Redis", [
    { title: "Memory used of its limit", unit: "percent", queries: [['100 * redis_memory_used_bytes{cluster=~"$cluster"} / redis_memory_max_bytes{cluster=~"$cluster"}', "{{database}}"]] },
    { title: "Keys", unit: "short", queries: [['sum by (cluster, database) (redis_db_keys{cluster=~"$cluster"})', "{{database}}"]] },
    { title: "Clients", unit: "short", queries: [['redis_connected_clients{cluster=~"$cluster"}', "{{database}}"]] },
  ]],
];

/** The clusters of the choice, as LogsQL wants them: a regular expression, .* for all. */
const LOGS_OF = 'cluster:~"${cluster:regex}"';
const LOG_ERRORS = "(i(error) OR i(fatal) OR i(panic))";

/** The logs, under the metrics: lines and errors per app, and the lines themselves, filtered by $logs. */
function logsRow(y: number, first: number): Record<string, unknown>[] {
  let id = first;
  const stats = (title: string, filter: string, x: number) => ({
    id: id++, type: "timeseries", title, datasource: LOGS_DATASOURCE,
    gridPos: { h: 8, w: 12, x, y: y + 1 },
    fieldConfig: { defaults: { unit: "short" }, overrides: [] },
    options: { legend: { displayMode: "list", placement: "bottom" }, tooltip: { mode: "multi" } },
    targets: [{ refId: "A", datasource: LOGS_DATASOURCE, queryType: "statsRange", step: "1m", legendFormat: "{{cluster}} {{app}}", expr: `${LOGS_OF} ${filter} app:~".+" | stats by (cluster, app) count() as lines` }],
  });
  return [
    { id: id++, type: "row", title: "Logs", collapsed: false, gridPos: { h: 1, w: 24, x: 0, y } },
    stats("Log lines per minute by app", "", 0),
    stats("Error lines per minute by app", LOG_ERRORS, 12),
    {
      id: id++, type: "logs", title: "Logs (filter with the Logs box, in LogsQL)", datasource: LOGS_DATASOURCE,
      gridPos: { h: 14, w: 24, x: 0, y: y + 9 },
      options: { showTime: true, wrapLogMessage: true, sortOrder: "Descending", enableLogDetails: true },
      targets: [{ refId: "A", datasource: LOGS_DATASOURCE, queryType: "instant", maxLines: 1000, expr: `${LOGS_OF} ($logs)` }],
    },
  ];
}

/** The dashboard of stardust: one per witness, with a choice of cluster, and the logs when it keeps them. */
export function dashboard(logs = false): Record<string, unknown> {
  const panels: Record<string, unknown>[] = [];
  let y = 0;
  let id = 1;
  for (const [title, specs] of ROWS) {
    panels.push({ id: id++, type: "row", title, collapsed: false, gridPos: { h: 1, w: 24, x: 0, y: y++ } });
    specs.forEach((p, i) => {
      panels.push({
        id: id++, type: "timeseries", title: p.title, datasource: DATASOURCE,
        gridPos: { h: 8, w: 12, x: (i % 2) * 12, y: y + Math.floor(i / 2) * 8 },
        fieldConfig: { defaults: { unit: p.unit }, overrides: [] },
        options: { legend: { displayMode: "list", placement: "bottom" }, tooltip: { mode: "multi" } },
        targets: p.queries.map(([expr, legendFormat], j) => ({ refId: String.fromCharCode(65 + j), datasource: DATASOURCE, expr, legendFormat })),
      });
    });
    y += Math.ceil(specs.length / 2) * 8;
  }
  if (logs) panels.push(...logsRow(y, id));
  return {
    uid: "stardust", title: "stardust", schemaVersion: 39, version: 1, editable: false,
    time: { from: "now-6h", to: "now" }, refresh: "1m",
    templating: {
      list: [{
        name: "cluster", label: "Cluster", type: "query", datasource: DATASOURCE,
        query: { query: "label_values(up, cluster)", refId: "cluster" }, definition: "label_values(up, cluster)",
        includeAll: true, multi: true, allValue: ".*", current: { text: "All", value: "$__all" }, refresh: 2,
      }, ...(logs ? [{ name: "logs", label: "Logs", type: "textbox", query: "*", current: { text: "*", value: "*" } }] : [])],
    },
    panels,
  };
}

/** The name Google Cloud gives the volume inside the machine: /dev/disk/by-id/google-<name>. */
export const GCP_DEVICE_NAME = "stardust-telemetry";

/** Waits up to 10 minutes for the one device at that path: the volume can be attached after the machine boots. */
const waitForPath = (device: string) => `DEVICE=${device}
for i in $(seq 1 120); do [ -e "$DEVICE" ] && break; sleep 5; done
[ -e "$DEVICE" ] || { echo "telemetry: the volume $DEVICE never appeared" >&2; exit 1; }`;

/**
 * Vultr names a volume's device after its mount_id, which the machine cannot be told: the volume points to
 * the machine, so the machine cannot point back. It is the one disk besides the system's; with none after
 * 10 minutes, or more than one, nothing is touched.
 */
const VULTR_FIND = `SYSTEM=$(lsblk -no PKNAME "$(findmnt -no SOURCE /)" | head -n 1)
[ -n "$SYSTEM" ] || SYSTEM=$(basename "$(findmnt -no SOURCE /)")
DISKS=
for i in $(seq 1 120); do
  DISKS=$(lsblk -dno NAME,TYPE | awk -v sys="$SYSTEM" '$2 == "disk" && $1 != sys { print $1 }')
  [ -n "$DISKS" ] && break
  sleep 5
done
[ "$(echo "$DISKS" | grep -c .)" -eq 1 ] || { echo "telemetry: expected one disk besides the system's, found: $DISKS" >&2; exit 1; }
DEVICE=/dev/$DISKS`;

/** How the setup finds the volume of the metrics on each provider. Hetzner keeps no telemetry (spec.ts). */
function findVolume(w: Witness): string {
  switch (w.provider) {
    case "vultr":
      return VULTR_FIND;
    case "gcp":
      return waitForPath(`/dev/disk/by-id/google-${GCP_DEVICE_NAME}`);
    default:
      return waitForPath(`/dev/disk/by-id/scsi-0DO_Volume_${volumeName(w)}`);
  }
}

/**
 * Gives the volume a filesystem only when it is blank: DigitalOcean formats its volumes, Vultr's and Google's
 * come empty. A disk with anything on it that is not ext4 (a partition table, another filesystem) is never
 * formatted: the setup stops instead. Mounted by the filesystem's UUID, which no renaming of devices changes.
 */
const FORMAT_IF_BLANK = `set +e
blkid -p "$DEVICE" >/dev/null 2>&1
PROBE=$?
set -e
if [ "$PROBE" -eq 2 ]; then
  mkfs.ext4 -q -L stardust-tel "$DEVICE"
elif [ "$PROBE" -ne 0 ] || [ "$(blkid -p -o value -s TYPE "$DEVICE")" != ext4 ]; then
  echo "telemetry: $DEVICE is not blank and has no ext4 filesystem; not formatting it" >&2
  exit 1
fi
UUID=$(blkid -p -o value -s UUID "$DEVICE")`;

/**
 * The script that sets telemetry up on the first boot, after Bun: finds the volume, gives it a filesystem
 * when it is blank, mounts it and grows its filesystem to the volume, installs VictoriaMetrics and Grafana
 * checked against their digests, and starts them. It can run again.
 */
/** VictoriaLogs and its data source for Grafana, when the witness keeps the logs. */
function logsSetup(): string {
  const { victoriaLogs: vl, logsPlugin } = TELEMETRY_RELEASES;
  return `id victorialogs >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin victorialogs
curl -fsSL --retry 5 -o /tmp/vl.tar.gz ${vl.url}
echo '${vl.sha256}  /tmp/vl.tar.gz' | sha256sum -c -
tar -xzf /tmp/vl.tar.gz -C /usr/local/bin victoria-logs-prod
curl -fsSL --retry 5 -o /tmp/vl-plugin.zip ${logsPlugin.url}
echo '${logsPlugin.sha256}  /tmp/vl-plugin.zip' | sha256sum -c -
mkdir -p /var/lib/grafana/plugins
rm -rf /var/lib/grafana/plugins/victoriametrics-logs-datasource
unzip -q /tmp/vl-plugin.zip -d /var/lib/grafana/plugins
chown -R grafana: /var/lib/grafana/plugins
rm -f /tmp/vl.tar.gz /tmp/vl-plugin.zip
mkdir -p ${TELEMETRY_DATA}/vl
chown -R victorialogs: ${TELEMETRY_DATA}/vl
systemctl daemon-reload
systemctl enable --now victoria-logs
`;
}

function telemetrySetup(w: Witness): string {
  const { victoriaMetrics: vm, grafana } = TELEMETRY_RELEASES;
  return `#!/bin/sh
set -eu
${findVolume(w)}
${FORMAT_IF_BLANK}
mkdir -p ${TELEMETRY_DATA}
grep -q ' ${TELEMETRY_DATA} ' /etc/fstab || echo "UUID=$UUID ${TELEMETRY_DATA} ext4 defaults,nofail,discard,noatime 0 2" >> /etc/fstab
mountpoint -q ${TELEMETRY_DATA} || mount ${TELEMETRY_DATA}
# The volume grows in place when disk changes (${w.telemetry!.disk} GiB), which also replaces this machine: its filesystem grows here, mounted.
resize2fs "$DEVICE"
id victoriametrics >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin victoriametrics
curl -fsSL --retry 5 -o /tmp/vm.tar.gz ${vm.url}
echo '${vm.sha256}  /tmp/vm.tar.gz' | sha256sum -c -
tar -xzf /tmp/vm.tar.gz -C /usr/local/bin victoria-metrics-prod
curl -fsSL --retry 5 -o /tmp/grafana.deb ${grafana.url}
echo '${grafana.sha256}  /tmp/grafana.deb' | sha256sum -c -
DEBIAN_FRONTEND=noninteractive apt-get install -y /tmp/grafana.deb
rm -f /tmp/vm.tar.gz /tmp/grafana.deb
mkdir -p ${TELEMETRY_DATA}/vm ${TELEMETRY_DATA}/grafana
chown -R victoriametrics: ${TELEMETRY_DATA}/vm
chown -R grafana: ${TELEMETRY_DATA}/grafana
systemctl daemon-reload
systemctl enable --now victoria-metrics
${w.telemetry!.logs ? logsSetup() : ""}systemctl enable grafana-server
systemctl restart grafana-server
`;
}

/** The files telemetry adds to the witness: path, content and mode. */
export function telemetryFiles(w: Witness): [path: string, content: string, mode: string][] {
  const t = w.telemetry!;
  const logs: [string, string, string][] = t.logs
    ? [["/etc/systemd/system/victoria-logs.service", vlUnit(t.logs.retention, t.disk), "0644"], ["/etc/stardust-witness/grafana/datasources/stardust-logs.yaml", GRAFANA_LOGS_DATASOURCE, "0644"]]
    : [];
  return [
    ["/etc/systemd/system/victoria-metrics.service", vmUnit(t.retention), "0644"],
    ...logs,
    ["/etc/systemd/system/grafana-server.service.d/stardust.conf", GRAFANA_DROPIN, "0644"],
    ["/etc/stardust-witness/grafana/datasources/stardust.yaml", GRAFANA_DATASOURCE, "0644"],
    ["/etc/stardust-witness/grafana/dashboards/stardust.yaml", GRAFANA_DASHBOARDS, "0644"],
    ["/etc/stardust-witness/grafana/dashboards/stardust.json", JSON.stringify(dashboard(!!t.logs)), "0644"],
    ["/opt/stardust-witness/telemetry-setup.sh", telemetrySetup(w), "0700"],
    // The server reads its rules from here; without the file it alerts on none.
    ...(w.telemetry!.alerts.enabled ? [[ALERTS_FILE, JSON.stringify(alertRules(w.telemetry!.alerts)), "0644"] as [string, string, string]] : []),
  ];
}
