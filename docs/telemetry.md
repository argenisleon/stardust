# Telemetry

> **[Tested on DigitalOcean](#tested) on December 7 and 8, 2026**: witness in San Francisco, cluster in New York with MySQL, PostgreSQL and Redis. The metrics of nodes, pods, volumes and the three databases arrived; the dashboard showed them; replacing the witness machine lost no samples. Also tested through the MCP, with a token limited to the `requirements` list. On December 8 the [automatic measuring](#automatic-measuring) was tested: the `metrics` field of apps, ports named `metrics` and the watcher that adds and removes the exporters. The same day, through the MCP, [two clusters on one witness and the full volume](#two-clusters-and-the-full-volume) were tested: the witness alerts, `telemetry_query` says so, and with more `disk` everything comes back without losing samples. On December 9, [the logs](#the-logs-on-digitalocean): labelled, redacted before leaving the cluster, kept after the pod and the cluster were gone, and in Grafana next to the metrics.

The metrics of the clusters (CPU, memory, disk and network of each node; CPU, memory and restarts of each pod; volume usage; PostgreSQL, MySQL and Redis) and the logs of every pod are stored on the [witness](witness.md), outside the clusters, and shown in Grafana. A cluster that goes down does not take with it the metrics and the logs that explain why it went down, and a pod that is replaced does not take its last lines.

Everything is open source: [VictoriaMetrics](https://victoriametrics.com) stores the metrics and [VictoriaLogs](https://docs.victoriametrics.com/victorialogs/) the logs, [Grafana](https://grafana.com) shows them and, in each cluster, `vmagent` collects and sends the metrics and [Vector](https://vector.dev) the logs.

## How to turn it on

In the witness spec, on DigitalOcean, Vultr or Google Cloud:

```yaml
witness:
  name: vigia
  provider: vultr       # digitalocean, vultr or gcp; not Hetzner (see below)
  region: ewr
  telemetry:
    disk: 20       # GiB of the metrics volume (10 to 1000; on Vultr with HDD only, from 40)
    retention: 30  # days kept (7 to 3650)
    logs: { retention: 14 }   # days the logs are kept (1 to 3650; default 14); logs: false keeps none
```

**Where to put it:** in a cloud where none of the clusters that send it metrics lives. If the witness shares a cloud with the primary cluster, an outage of that cloud takes down the cluster, its metrics and the alerts at the same time: just when they are needed most. With the clusters on DigitalOcean, for example, the metrics witness goes on Vultr or Google Cloud.

| Provider | Telemetry | Metrics volume |
|---|---|---|
| DigitalOcean | Yes (tested) | DigitalOcean volume, already formatted |
| Vultr | Yes ([tested](#on-vultr-and-google-cloud)) | Block storage: NVMe (`high_perf`) in `ewr` and `ams`; in the other regions HDD only (`storage_opt`), 40 GiB minimum |
| Google Cloud | Yes ([tested](#on-vultr-and-google-cloud)) | `pd-balanced` disk in the witness zone |
| Hetzner | No | stardust does not make the volume of a Hetzner witness yet. `witness_plan` rejects it with that message. |

On Vultr and Google Cloud the volume arrives empty: the machine gives it an ext4 file system only if it has nothing on it (if it has another file system or partitions, it stops without touching it) and mounts it by its UUID. On Google Cloud it appears under a fixed name (`/dev/disk/by-id/google-stardust-telemetry`). On Vultr the device name comes from the volume and the machine cannot know it in advance (the volume points to the machine, not the other way around), so it takes **the only disk besides the system one**; if it finds two or none in 10 minutes, it touches nothing and fails.

`witness_plan` and `witness_apply` (or `stardust witness vigia.yaml`). Then, in the spec of each cluster:

```yaml
platform:
  telemetry: { witness: vigia.yaml }
```

and `platform_plan` / `platform_apply` (or `plan` and `apply`, which install the platform). The path is relative to the folder of the cluster spec, like the one for `monitor`.

With that, everything that exists is measured automatically, and so is whatever is added later: each node (also the ones the autoscaler creates), each pod, PostgreSQL, each MySQL and Redis, and any container with a port named `metrics`. Two parts can be turned off:

```yaml
platform:
  telemetry:
    witness: vigia.yaml
    metricsPorts: false   # do not read ports named metrics without annotations (default, true)
    exporters: false      # no MySQL and Redis exporters and no watcher for them (default, true)
    logs: false           # do not send this cluster's logs (default, true, when the witness keeps logs)
```

**An app's own metrics** (Prometheus format) are requested in its `apps` entry:

```yaml
apps:
  - { name: web, image: ghcr.io/acme/shop, port: 8080, metrics: {} }                    # on its port, at /metrics
  - { name: worker, image: ghcr.io/acme/shop, command: [work], metrics: { port: 9100, path: /stats } }
  - { name: ruidosa, image: ghcr.io/acme/otra, port: 8080, metrics: { enabled: false } } # do not read it even if it has a metrics port
```

stardust puts the annotations `prometheus.io/scrape`, `prometheus.io/port` and `prometheus.io/path` on its pods, and declares the port when it is not the app's own. An app without `port` needs `metrics.port`. Adding or changing it replaces the app's replicas once, like a new image (`apps_plan` / `apps_apply`).

The design skill puts telemetry on every production cluster and writes the witness spec if it does not exist; removing the `telemetry` line turns it off.

To stop sending metrics, remove `telemetry` from the cluster spec and apply again: what was installed in the cluster is deleted, and the metrics and logs already sent stay on the witness.

## Logs

With `telemetry`, the witness also keeps **the logs of every pod** of the clusters that send to it, by default 14 days (`logs.retention`). They outlive the pod that wrote them and the cluster itself: after a pod is replaced, or with the cluster down or destroyed, its lines are still on the witness.

| What | How |
|---|---|
| What is kept | Every line every container writes to its standard output or error, in every namespace, with the fields `cluster`, `namespace`, `pod`, `container`, `app` (the stardust app, from its `stardust.dev/app` label), `node` and `stream` (`stdout` or `stderr`). Logs written to files inside the container are not collected. |
| Secrets | Taken out **in the cluster, before they leave it**, and again when a line is shown: `password=`, `token:`, `secret`, `api_key`, `access_key`, `client_secret` (in plain text, query strings and JSON), `Authorization: Bearer`/`Basic` and any other bearer token, and the password of `user:password@` in URLs. They become `[REDACTED]`. Other secrets an app prints in its own words are not recognized: an app should not log them. |
| Where | VictoriaLogs on the witness, on the same volume as the metrics, in its own folder. It never takes more than **half the volume**: past that it deletes its oldest days, so the logs never leave the metrics without room. |
| How long | `logs.retention` days (14 by default), or less if half the volume fills first. |
| While the witness does not answer | Vector keeps up to 512 MiB per node on the node's disk (`/var/lib/stardust-vector`) and sends them when it comes back. Past that it drops the **newest** lines (Vector's disk buffer keeps the oldest). A witness that **refuses** the lines (a key made from another password: 403) is not waited for: Vector drops them and says so in its log (`kubectl -n stardust-telemetry logs ds/vector`). |

**Why Vector and not vlagent.** VictoriaLogs' own collector (`vlagent`, stable) tails the pods of Kubernetes and buffers on disk, but it cannot change the text of a line: the secrets would have left the cluster and could only be hidden when read. Vector's `kubernetes_logs` source is stable and its `remap` rewrites each line before sending it. Fluent Bit could too, but through Lua patterns, which are not regular expressions. Checked on December 8, 2026 against the docs of vlagent (VictoriaLogs 1.55), Vector 0.63 and Fluent Bit 5.2.

**Turn them off:** `logs: false` in the witness spec (it keeps none; the witness machine is replaced, the metrics stay) or `logs: false` in `platform.telemetry` of one cluster (that cluster sends none). Logs already kept stay until their days are over.

**Reading them by the cluster's name.** `logs` (MCP) and `stardust logs <cluster> --app <name>` (CLI) read an app's or a database's lines from the pods while they have them and from the witness otherwise (the cluster down, its pods gone or newer than the window, or `since` over an hour), and say which ([docs/apps.md](apps.md#from-wherever-they-are-logs)). `telemetry_logs` is the free query, for several apps or clusters at once. Both, and `telemetry_query` and `telemetry_open`, take the witness by `specFile`, by its name (`witness`) or as the one a cluster sends to (`cluster`), from the [inventory](inventory.md).

**Disk.** Logs grow much faster than metrics, and how fast depends on the apps more than on the cluster. A rule of thumb, **an estimate, not a measure**: a small cluster whose apps write about a line per request takes about 100 MiB a day on the volume (VictoriaLogs compresses plain lines about ten times); one whose apps log much more, 1 GiB a day or more. With `disk: 20`, the logs have 10 GiB: 14 days of about 7 small clusters. `witness_plan` gives this estimate for the spec's retention.

## Cost

With telemetry the witness uses a bigger machine and a volume of its own. List prices; the plan shows the total:

| Provider | Machine | Volume | Total with 20 GiB (and the fixed address) |
|---|---|---|---|
| DigitalOcean | `s-1vcpu-2gb`, 12 USD (instead of 6) | 0.10 USD per GiB | 14 USD |
| Vultr | `vc2-1c-2gb`, 10 USD (instead of 5) | NVMe 0.10 USD per GiB; HDD 0.025 USD per GiB (from 40 GiB) | 15 USD with NVMe (`ewr`); with HDD and 40 GiB, 14 USD |
| Google Cloud | `e2-medium` (1 vCPU, 4 GB), 24.46 USD in us-central1 (without telemetry, `e2-small`, 12.23 USD) | 0.10 USD per GiB, plus 1 USD for the 10 GiB boot disk | 31.11 USD; more expensive in europe-west1, europe-west3 and southamerica-east1 |

In each cluster, the agents request about 100 m of CPU and 300 MiB of memory in total, plus 10 m and 32 MiB for each node and for each MySQL or Redis database, and 10 m and 64 MiB for the exporters watcher. For the logs, Vector on each node requests 20 m of CPU and 64 MiB of memory (limit 256 MiB), and may use up to 512 MiB of the node's disk while the witness does not answer.

The logs do not change the price of the witness: they use the same machine and the same volume. Size the volume for them (see [Logs](#logs)).

`estimate` (and the design) shows a note with the witness cost when the spec has `platform.telemetry`, because it is not part of the cluster: it is paid once for all the clusters that send to it.

## What gets installed

**On the witness**

| Piece | What for |
|---|---|
| VictoriaMetrics 1.157 (a single binary) | Stores the metrics on the volume. Listens only on the machine (`127.0.0.1:8428`). |
| VictoriaLogs 1.55 (a single binary) | Stores the logs on the volume, in at most half of it. Listens only on the machine (`127.0.0.1:9428`). |
| Grafana 13.3 (official package) | Shows the `stardust` dashboard. Listens only on the machine (`127.0.0.1:3000`). |
| VictoriaLogs data source for Grafana 0.35 (official plugin, signed) | Lets Grafana read the logs: the `Logs` row of the dashboard. |
| A provider volume (DigitalOcean, Vultr or Google Cloud) | Holds the data of both. If the machine is replaced, the volume is kept. It can grow but not shrink; the plan warns if it is going to be deleted, and applying it is refused unless you pass `--delete-metrics` (`deleteMetrics` in `witness_apply`). |

All are downloaded after checking their checksum (VictoriaMetrics and VictoriaLogs publish them; the plugin's was taken from its release). The only open port is still 443: the witness server lets metrics, logs and queries through according to the key.

**In the cluster** (namespace `stardust-telemetry`)

| Piece | What it measures |
|---|---|
| `vmagent` | Collects every 30 s and sends to the witness. If the witness does not respond, it keeps up to 520 MiB on the node's disk and sends it later. |
| `node-exporter` (one per node) | CPU, memory, disk and network of each node. |
| `kube-state-metrics` | Pods that restart or do not start, replicas of each deployment. It does not read secrets. |
| The kubelet metrics | CPU and memory of each container, usage of each volume. |
| PostgreSQL | Its own metrics (CloudNativePG publishes them). |
| One exporter per MySQL and Redis database | Connections, queries, memory, keys. They read the password from their database's secret. |
| `stardust-exporters` (the watcher) | Every 30 s it looks at the cluster's MySQL and Redis databases: it creates the exporter of a new database and deletes the one of a database that is gone, without waiting for the platform to be applied. It runs with the agent image and can only list the `statefulsets` and create or delete `deployments` in the `databases` namespace; it does not read their secrets. It does not touch an exporter that already exists: `platform_apply` updates it. |
| The apps that ask for it | With `metrics` in their `apps` entry, or with the annotations `prometheus.io/scrape: "true"` and `prometheus.io/port` on their pods; that port must be among the container's `ports`. |
| Ports named `metrics` | Any container in any namespace with a port named `metrics` is read without annotations (job `metrics-ports`), at `/metrics`. Pods with `prometheus.io/scrape: "false"` are left out. |
| `vector` (one per node, the control node too) | The logs of every pod but its own, read from `/var/log/pods`, with the secrets taken out, sent to the witness with the write key. It runs as root (the kubelet writes the logs as root) with no capabilities and a read-only file system; it writes only `/var/lib/stardust-vector` on the node. Removing telemetry leaves that folder on the nodes. |

Each metric carries the `cluster` label with the cluster name, so several clusters share the witness and the dashboard lets you choose which one to see.

All images are pinned by their digest (`@sha256:`).

## Keys

Both come from `STARDUST_BACKUP_PASSWORD`, like the monitor's, and they are different from each other:

- **The write key** is held by each cluster: it can only send metrics and logs, not read them.
- **The read key** stays on the user's computer: it queries the metrics and the logs and opens Grafana. It never reaches the browser.

VictoriaMetrics admin routes (deleting series, etc.) do not get through the witness server with any key. Of VictoriaLogs only two things get through: writing JSON lines (`/insert/jsonline`, write key) and its queries (`/select/logsql/…`, read key).

## How to see them

**From Claude Code**: `telemetry_query` runs a PromQL query and returns one line per series; `telemetry_logs` runs a LogsQL query and returns the newest lines (100 by default, at most 1,000) of the last 24 hours (or `since`: `30m`, `6h`, `7d`), oldest first, as `time cluster namespace/pod [container] message`, with secrets taken out and each message cut at 2,000 characters; `telemetry_open` gives an `http://127.0.0.1:…` address to open Grafana in the browser. That address only works on this computer and for 2 hours.

**From the terminal**:

```sh
bun run cli -- witness vigia.yaml --query 'sum by (cluster, instance) (rate(node_cpu_seconds_total{mode!="idle"}[5m]))'
bun run cli -- witness vigia.yaml --logs 'app:=web i(error)' --since 1h --limit 50
bun run cli -- witness vigia.yaml --open
```

In Grafana, the `Logs` row of the `stardust` dashboard shows the lines and the error lines per minute of each app of the chosen clusters, under their metrics; the `Logs` box at the top filters the lines with LogsQL (`*` is all).

Useful queries:

| Question | PromQL |
|---|---|
| CPU of each node | `sum by (cluster, instance) (rate(node_cpu_seconds_total{mode!="idle"}[5m]))` |
| Free memory of each node | `node_memory_MemAvailable_bytes` |
| Pods that restarted in the last hour | `increase(kube_pod_container_status_restarts_total[1h]) > 0` |
| Volumes above 80 % | `kubelet_volume_stats_used_bytes / kubelet_volume_stats_capacity_bytes > 0.8` |
| Are the databases responding? | `pg_up`, `mysql_up`, `redis_up` |

Useful log queries ([LogsQL](https://docs.victoriametrics.com/victorialogs/logsql/): a word matches whole words and is case sensitive, `i(word)` in any case; fields with `field:=value`, `field:~"regex"`):

| Question | LogsQL (`since`) |
|---|---|
| Errors of an app in the last hour | `app:=web (i(error) OR i(fatal) OR i(panic))` (`1h`) |
| The last lines of a pod before it died | `pod:="web-5d9f8c7b4-x2k1p"` (`limit` 50) |
| Everything a cluster said while it went down | `cluster:=shop` (`6h`) |
| The errors of the databases | `namespace:=databases i(error)` |
| A request by its id | `"9f1c2e"` |
## Alerts

The witness checks the metrics every minute and alerts through its channels (ntfy or email, the same as the [monitor](witness.md)) when something gets into trouble, and again with "(resolved)" when it has not happened for 2 minutes. An alert groups by cluster and by rule, and arrives only after the rule has held for several minutes in a row, so a spike does not wake anyone up.

| Rule | Alerts when | Waits |
|---|---|---|
| The cluster stopped sending metrics | It has sent nothing for more than 3 minutes: its nodes or vmagent went down. No other alert can arrive from that cluster in the meantime. | 1 min |
| Disk of a node | Goes above `diskPercent` (85 %). | 2 min |
| Volume | A volume of an app or a database goes above `diskPercent`. A volume with no pod mounting it is not measured. | 2 min |
| Memory of a node | Goes above `memoryPercent` (90 %). | 2 min |
| Node that is not ready | Kubernetes considers it down. | 2 min |
| Database that does not respond | `mysql_up`, `redis_up` or `cnpg_collector_up` at 0, or its exporter does not respond. | 2 min |
| Container that restarts | `restarts` (3) restarts or more in 15 minutes. It resolves when 15 minutes pass without a restart. | 2 min |
| Missing replicas | A deployment has fewer replicas available than it asks for. | 10 min, longer than a normal deployment |
| Error lines of an app (off unless asked for) | An app writes more than `perMinute` (100) lines a minute with the word error, fatal or panic, in any case. | `minutes` (5) |

They are on for every witness that has `telemetry`. They are adjusted or turned off in its spec, and the witness is applied:

```yaml
witness:
  name: vigia
  provider: digitalocean
  region: sfo3
  telemetry:
    alerts: { diskPercent: 80, memoryPercent: 90, restarts: 5 }   # or { enabled: false }
```

The error lines alert is off by default: how many errors are normal depends on the app. It is turned on with `alerts: { logErrors: {} }` (or `{ perMinute: 50, minutes: 3 }`), and needs the logs.

vmagent and `kube-state-metrics` can run on the control node and they flag a down node after 30 s, so a cluster whose only worker node goes down keeps reporting and the alert says which node it is.

## If something fails

| Symptom | What to do |
|---|---|
| "keeps no telemetry" | The witness spec has no `telemetry`. Add it and apply the witness before the cluster. |
| "has keys made from another STARDUST_BACKUP_PASSWORD" | The password on this computer is not the witness's. |
| "No data" | The cluster has not applied `platform.telemetry` yet, or `vmagent` cannot reach the witness: `kubectl -n stardust-telemetry logs deploy/vmagent`. |
| A new database without metrics | The watcher takes up to 30 s plus the time the exporter takes to start. If it does not arrive: `kubectl -n stardust-telemetry logs deploy/stardust-exporters`. With `ImagePullBackOff`, the agent image of this stardust version is not published; `platform_apply` still creates the exporters of the databases that exist. |
| An app's dashboard is empty | The app does not respond on that port and path, or its container does not declare the port: `kubectl -n stardust-apps port-forward deploy/<app> 9100` and open `/metrics`. |
| `platform_apply` says "node-exporter does not run on every node yet" | A node is down or still joining: it is not an error, its metrics arrive when it comes back. |
| "The cluster stopped sending metrics" arrives | Its worker nodes went down or vmagent cannot reach the witness: `kubectl get nodes` and `kubectl -n stardust-telemetry logs deploy/vmagent`. A cluster with the telemetry from before December 8, 2026 does not move vmagent to the control node: apply its platform. |
| Grafana answers 502 | Grafana did not start on the witness (on the first creation it takes a few minutes to install). |
| `telemetry_logs` says "No logs" | Nothing matches in that time: widen `since` or the query. Right after `platform_apply` the first lines take a few seconds. If it lasts: `kubectl -n stardust-telemetry logs ds/vector`. |
| `telemetry_logs` says the witness "refused the key" | The witness was applied before it kept logs: `witness_plan` and `witness_apply` (the machine is replaced, the metrics stay). Or the password on this computer is not the witness's. |
| "keeps no logs" | The witness spec has `logs: false`. |
| A secret shows in a line | The app printed it in a form the redaction does not know. It is on the witness until the line's days are over: tell the user, and fix the app so it does not log it. |
| Alert "the metrics volume is at N %", or `telemetry_query` starts with "Warning: the witness's volume of metrics is N% full" | When it fills up, VictoriaMetrics stops storing (read-only) and the dashboard shows nothing new. Each cluster keeps what it could not send, up to 520 MiB, and sends it later. Raise `disk` in the witness spec (or lower `retention`) and apply it: the volume grows in place, the machine is replaced (about 3 minutes without watching the clusters) and its file system grows on boot. No alert comes back: `telemetry_query` stops warning. A witness created before December 8, 2026 does not alert: apply its spec again. |

## Tested

On DigitalOcean, on December 7, 2026, with the CLI: witness `vigia` in sfo3 (`telemetry: { disk: 10, retention: 7 }`) and cluster `tel-do` in nyc3 (1 small control node and 1 small node; MySQL `tienda`, 1-instance PostgreSQL `pedidos` and Redis `cola`).

| Step | Result |
|---|---|
| Create the witness | It responded 3 min 12 s after `--plan-id`, with VictoriaMetrics and Grafana installed on the volume. |
| Create the cluster with `platform.telemetry` | 13 min in total; the telemetry was installed at the end, with exporters for `cola` and `tienda`. |
| Metrics | After a few minutes, 8,107 series: the 6 jobs (`node`, `kubelet`, `cadvisor`, `kube-state-metrics`, `databases`, `apps`) up and none down. `mysql_up`, `redis_up` and `cnpg_collector_up` at 1. |
| `--open` | Grafana opened without a password on `127.0.0.1`. The `stardust` dashboard showed data in all its rows (nodes, pods, volumes, PostgreSQL, MySQL, Redis). Without the address cookie, 403. |
| Keys | The write key, the monitor's key and the read key when writing: 403. The read key, 200. The delete-series route: 403 with any key. Ports 8428 and 3000 do not respond from outside. |
| Replace the witness machine (change `retention`) | The plan replaced the machine and did not touch the volume. It took 3 min 56 s. The oldest sample was still there, and during the outage there were 2 samples per minute: vmagent kept on its disk what it could not send (32 failed sends, 0 dropped) and sent it when it came back. |
| Remove `telemetry` from the cluster spec | `platform` deleted the namespace, the exporters and the permissions; the databases stayed the same. |
| Delete | Cluster (12 resources and 3 disks) and witness (7 resources, with the volume) deleted; nothing was left in the account. |

What the test found, already fixed:

- Queries right after installing say "No data" for a minute or two: VictoriaMetrics takes a while to show the new series.
- Pods with several ports (cert-manager) gave duplicate targets in the `apps` job: now only the port named by the annotation is read.
- vmagent does not accept less than about 512 MiB of disk queue and raised the value above the `emptyDir` limit by itself: now it is 520 MiB, with a 640 Mi limit.
- After creating a witness with telemetry, the next step shown only talked about the monitor: now it also says how to send it the metrics.

### Automatic measuring

On DigitalOcean, on December 8, 2026, with the CLI and agent 0.1.15: witness `vigia2` in sfo3 and cluster `tel-auto` in nyc3 (1 small control node and 1 small node, with `storage` and `telemetry`). Two apps with the Pushgateway image, which publishes metrics on 9091: `gw` with `metrics: {}` and `quiet` with `metrics: { enabled: false }`.

| Step | Result |
|---|---|
| Create the witness and the cluster | Witness in 3 min 15 s; cluster in 4 min 42 s, with the telemetry and the `stardust-exporters` watcher running. |
| The `metrics` field of apps | `gw` was read in the `apps` job; `quiet`, with the same port, was not read in any job. |
| A pod with a port named `metrics` and no annotations (`kubectl apply` in `default`) | It was read in the `metrics-ports` job. CoreDNS and the kubelet certificate approver, which have a `metrics` port, were also read on their own. |
| A Redis created without `platform_apply` (the way the platform creates it, but from a script) | The watcher created its exporter 8 s later; `redis_up` reached the witness at 1. |
| Delete that Redis's `statefulset` by hand | The watcher deleted the exporter 1 s later. The Redis disk stayed, as with any deleted database: `destroy` listed it and deleted it with `--delete-volumes`. |
| Remove `telemetry` from the spec and `platform --yes` | The namespace, the watcher, its `Role` in `databases` and the `ClusterRole`s were deleted; nothing of the telemetry was left. |
| Delete | Cluster (12 resources and 1 disk) and witness (7 resources); nothing was left in the account. |

What the test found, already fixed: this page said `-n apps` to check an app; the namespace of the apps is `stardust-apps`.

### Alerts and three clusters on one witness

On DigitalOcean, on December 8, 2026, all through the MCP: witness `vigia` in sfo3 and three clusters in nyc3 with 1 control node and 1 node each, `tel-do` (with a 1 GiB Redis), `mcpapps-do` and `mcpdb-do` (with a PostgreSQL). The alerts arrived through ntfy.

| Step | Result |
|---|---|
| Create the three clusters at once | In 4 min 37 s, 7 min 23 s and 9 min 22 s. |
| A container that exits on start (`tel-do`) | "container that restarted 3 times or more" after 3 min. "replicas missing for 10 minutes" also arrived after 3 min: the query took the minimum over 10 minutes of history, which a new deployment does not have. Fixed: each rule waits for its own minutes. |
| Fill the Redis volume to 98 % | "volume above 85 %" after 4 min. When the Redis was turned off it resolved on its own, because an unmounted volume is not measured. |
| Turn off the Redis | "database that does not respond: cola" after 2 min; it resolved when it was turned on. |
| Turn off the only worker node of `mcpapps-do` | Nothing arrived: vmagent and `kube-state-metrics` could only run on that node and the cluster stopped sending. Fixed: new rule "the cluster stopped sending metrics" (it arrived when the witness was applied again) and vmagent and `kube-state-metrics` move to the control node; after applying the platform, "(resolved)" and "node that is not ready: mcpapps-do-web-1". When the node was turned on, "(resolved)". |
| `platform_apply` with that node off | It failed after 5 min waiting for `node-exporter` on the down node. Fixed: it finished in 2 min saying it is missing on one node. |
| Load of the 2 GB witness with three clusters | About 17,300 series (3,500 to 8,000 per cluster) and 580 samples per second; memory at 48 %, load almost 0. With two clusters it was at 41 %. |
| Delete | The three clusters (with their disks) and the witness, through the MCP. |

A node's disk and a node's memory were not triggered: they are the same query as the volume, with another metric.

**A cluster on Google Cloud**, the same day and through the MCP: witness in sfo3 and cluster `gnl` in us-central1 (1 control node and 1 node), with a service account that had only the three roles of `requirements`. The cluster was created in 2 min 54 s and its metrics reached the DigitalOcean witness over 443: the five jobs up and 4,100 series. A container that exits on start gave "container that restarted 3 times or more" after 3 min and "replicas missing" after 10 min, as it should; when it was deleted, "(resolved)". `destroy` and `witness_remove` left no machines, addresses or disks.

### How many clusters fit on a 2 GB witness

On December 8, 2026, a witness freshly created through the MCP (`s-1vcpu-2gb`) received the metrics of simulated clusters: a script sent every 30 s, with the write key and acting as vmagent (remote write with zstd), 6,000 series per cluster, the size of a real small cluster (those in the tests had 3,500 to 8,000). Five minutes per stage:

| Clusters | Series | Witness memory | Load | Count all series | A dashboard query (1 h) | Failed sends |
|---|---|---|---|---|---|---|
| 0 | 0 | 40 % | 0.7 at start | 0.1 s | 0.1 s | — |
| 3 | 18,000 | 41-43 % | 0.1-0.3 | 0.2-0.3 s | 0.08 s | 0 of 30 |
| 6 | 36,000 | 42-43 % | 0.0-0.2 | 0.4-0.6 s | 0.09 s | 0 of 60 |
| 10 | 60,000 | 43-45 % | 0.0-0.1 | 0.4-0.8 s | 0.09 s | 0 of 100 |
| 15 | 90,000 | 46-49 % | 0.0-0.1 | 0.8-1.4 s | 0.1 s | 0 of 150 |
| 20 | 120,000 | 51-55 % | 0.0-0.2 | 0.8-1.7 s | 0.1 s | 0 of 200 |

Memory and CPU are not the limit: with 20 clusters almost half was still free. The limit is the disk: in 25 minutes 42 MiB were written for 3.2 million samples, about 13 bytes per sample, because freshly arrived data is not compacted yet and the simulated data compresses worse than real data. VictoriaMetrics usually ends up around 1 byte per sample once compacted; a cluster of 6,000 series sends about 520 million samples in 30 days, so the estimate is between 0.5 and 1 GiB per cluster per month: `disk: 20` with `retention: 30` would be enough for about 15 to 20 small clusters. It was not measured over days; that is what the volume alert at 90 % is for.

### Two clusters and the full volume

On DigitalOcean, on December 8, 2026, **all through the MCP** (a client that launches `src/mcp.ts` and calls one tool at a time, with the tokens stored encrypted): witness `vigia` in sfo3 (`disk: 10`) and two clusters in nyc3 with 1 control node and 1 node each, `tel-do` with a Redis and `mcpapps-do` with a Pushgateway app.

| Step | Result |
|---|---|
| `check`, `witness_plan` / `witness_apply`, `plan` / `apply` of both at once | Witness in 2 min 47 s; clusters in 6 min 10 s and 4 min 59 s. |
| Two clusters on the same witness | `telemetry_query` gave each job separately with its `cluster` label; `redis_up` only in `tel-do`. |
| `metrics: {}` on the app and `apps_plan` / `apps_apply` | The replica was replaced once and the app was read in the `apps` job 75 s later. The plan said nothing about the metrics: now it says "its metrics read at :9091/metrics". |
| Fill the volume (with the witness off, an auxiliary machine mounted it and filled it, leaving 4 MiB) | VictoriaMetrics started in read-only mode ("the storage is in read-only mode") and answered 503 to the clusters. Queries and Grafana kept working with the old data, but the dashboard went empty after 5 minutes, without saying why, and nobody was alerted. vmagent kept what was pending on its disk without dropping anything. |
| Empty it again | Within 2 minutes vmagent sent everything it had kept: 30 samples out of 30 possible in the last 15 minutes. |
| With the fix (witness applied again) and the volume full again | "[stardust] the metrics volume is at 100 %" arrived through ntfy, and `telemetry_query` started its answer with the warning. |
| Raise `disk` to 15 and `witness_plan` / `witness_apply` | The plan enlarged the volume and replaced the machine, without deleting anything; 3 min 39 s. VictoriaMetrics went back to storing and no sample was missing: 60 of 60 in 30 minutes. |
| `destroy_plan` / `destroy` and `witness_remove` | Everything was deleted; nothing was left in the account. |

What the test found, already fixed:

- With the volume full nobody was alerted. Now the witness alerts through its channels (ntfy or email) when it goes above 90 %, and again when it drops below 85 % on the same machine; `telemetry_query` says so at the start of its answer.
- Raising `disk` enlarged the volume but not its file system, which stayed the size it was. Now a change of `disk` replaces the machine and its boot enlarges the file system (`resize2fs`).
- `apps_plan` did not say that the app's metrics would be read.

### Through the MCP, with a limited token

The same day, the way the agent does it: an MCP client launched the server (`bun src/mcp.ts`) and called one tool at a time. The tokens were stored encrypted (`credentials-set`), not in the environment. The witness token had **only** the permissions that `requirements` asks for, `block_storage` included.

| Step | Result |
|---|---|
| `requirements` and `check` of the witness | It asked for the `block_storage` permissions; the token turned out valid. |
| `witness_plan` / `witness_apply` | 13 USD a month; created in 2 min 47 s, volume included: the limited token was enough. |
| `plan` / `apply` of the cluster | The `apply` was cut off after 3 min (the session closed) just as it was moving the state to the cluster. The next `plan` could not start: OpenTofu asked to confirm the state migration. Already fixed: `plan` finishes that migration and goes on. With that, `plan` showed no machine changes and the new `apply` installed the platform and the telemetry in 7 min. |
| `telemetry_query` | The 6 jobs up; `mysql_up`, `redis_up` and `cnpg_collector_up` at 1; CPU per node. A badly written query returned the VictoriaMetrics error. |
| `telemetry_open` | It gave the address; the `stardust` dashboard answered with its 22 panels; without the cookie, 403. |
| `destroy_plan` / `destroy` | It listed the 3 disks and their cost; with `volumes: delete` it deleted 12 resources and the 3 disks. |
| `witness_remove_plan` / `witness_remove` | It deleted the 7 resources with the limited token; nothing was left in the account. |

What it found, already fixed:

- An `apply` cut off while moving the state to the cluster left the cluster unable to plan. Now `plan` (and `rollout`) finish that move.
- The MCP `plan` did not say what the platform would install nor check its credentials before creating the machines, as the CLI does. Now it does.
- `witness_remove_plan` did not say that the volume with all the metrics is deleted. Now it does.

### On Vultr and Google Cloud

On December 8, 2026, with the CLI: witness `wt-vultr` on Vultr `ewr` (`telemetry: { disk: 20, retention: 7 }`, NVMe disk) and witness `wt-gcp` on Google Cloud `us-central1` (`disk: 10`, project `stardust-pruebas`), and the cluster `wt-do` on DigitalOcean nyc1 (1 small control node and 1 small node, Redis `colas`), which sent its metrics first to one and then to the other.

| Step | Google Cloud | Vultr |
|---|---|---|
| Create the witness | 8 resources; it responded with the startup script (no cloud-init) and the disk mounted | 7 resources; the machine was created but its server did not respond (below). Fixed, it responded |
| Cluster metrics | Nodes, pods, kubelet, kube-state-metrics and the Redis exporter | The same, after changing `telemetry.witness` with `platform --yes` |
| Grafana (`--open`) | The `stardust` dashboard with the series of `wt-do` | — |
| Test alert (`--test`) | Arrived through ntfy | Arrived through ntfy |
| Grow the disk (replaces the machine) | 10 → 15 GiB in 3 min 51 s; 34 samples before and 152 after: nothing was lost | 25 → 30 GiB in 3 min 53 s; 30 samples before and 148 after |
| Delete | Everything, together with the cluster | It failed once when releasing the IP (below); the second time, nothing was left |

What it found:

- **Vultr's Debian image ships with UFW active**, with only SSH open: the witness server did not respond to anyone, even though Vultr's firewall let 443 through. It was seen in the machine console (`[UFW BLOCK] … DPT=443`). Fixed: the boot opens the witness ports in UFW when it is active. It affected every witness on Vultr, with or without telemetry.
- **Vultr changes the boot data without starting over from scratch**, and cloud-init does not run again: a change to the witness would never have been applied. Fixed: a change to them replaces the machine, as with the other providers.
- **When deleting the Vultr witness, the reserved IP is not released right away** after the machine is deleted ("The server must be closed to detach this IP"): `--remove --yes` fails once and finishes the second time. Since that same day stardust waits 15 s and runs the delete again on its own, up to about 2 minutes, when that error appears (`tofuDestroy` in `src/engine.ts`, the same for the cluster, the witness and the cache); only with automated tests, not repeated on Vultr.
- **An awk variable named `system`** (an awk function) made the disk search fail on Vultr; an automated test found it before the cloud did.

### The logs on DigitalOcean

On December 9, 2026, with the CLI and the MCP: witness `lg-witness` in sfo3 (`telemetry: { disk: 10, retention: 7, logs: { retention: 3 }, alerts: { logErrors: { perMinute: 20, minutes: 2 } } }`) and cluster `lg-do` in nyc1 (1 small control node and 1 small node). A busybox pod labelled `stardust.dev/app: noisy` wrote, once a second, a normal line, an error line with a password, a token, a database URL with its password and an `Authorization: Bearer` header (all fake), and a numbered marker.

| Step | Result |
|---|---|
| Create the witness | It answered after `--plan-id`, with VictoriaLogs and its Grafana plugin installed on the volume; its user data, with the big files gzipped, about 28 KiB. |
| Create the cluster | `apply` installed telemetry with Vector on both nodes in 50 s. |
| Labels | Each line with `cluster`, `namespace`, `pod`, `container`, `app` (`noisy`), `node` and `stream`. |
| Redaction | `password=[REDACTED] token=[REDACTED] mysql://root:[REDACTED]@db:3306/shop Authorization: Bearer [REDACTED]`; searching the witness for the four fake secrets found nothing. |
| A Vector restart | The lines of the noisy pod arrived again 18 s after it; across five restarts, 370 markers in 370 seconds: none lost, none twice. |
| A pod that lived 8 seconds | Its line was there, redacted. |
| Delete the noisy pod | `telemetry_logs` (through the MCP) gave its last 4 lines, up to the second it was deleted; `| stats by (pod) count()` gave its error lines and the new pod's. |
| Error lines alert | "lg-do: app con más de 20 líneas de error por minuto" arrived through ntfy after 2 minutes (53 lines), and "(resuelto)" when the lines stopped. |
| Grafana | The `Logs` row under the metrics: the lines of the chosen cluster, redacted, and the error lines per minute of `noisy`. |
| Vector's use | 1 to 6 m of CPU and 31 to 40 MiB of memory per node. |
| Destroy the cluster | `destroy` deleted its 12 resources; afterwards `telemetry_logs` still gave its 2,852 lines, the last one from the second the noisy deployment was deleted. |

What the test found, already fixed:

- **Vector 0.63 did not replace `${STARDUST_INGEST_KEY}`** in its configuration: it sent that text as the key, the witness answered 403, and Vector dropped the lines without retrying (a 4xx is not retried). Now Vector reads the key from the file of its secret (`SECRET[telemetry.ingest]`, its `directory` backend), as vmagent does.
- **Vector looked for new log files every 60 s**: after a restart it began up to a minute late, and a pod that lived less than that could be missed. Now every 5 s.
- `telemetry_logs` showed `? ? ?/?` for the rows of a `stats` pipe: now it shows their fields.

## Not tested yet

- **Logs over days, with real apps**: how much of the volume they really take (the 100 MiB a day per small cluster is an estimate), and VictoriaLogs dropping its oldest days at half the volume.
- **Logs on Vultr and Google Cloud witnesses**, and with clusters on Vultr and Google Cloud (Talos writes the logs at `/var/log/pods` on every provider, but it was only seen on DigitalOcean).
- **The error lines alert** with a real app's errors (a Laravel stack trace): only a test pod was tried.

- **The witness with telemetry on Vultr**, in the HDD disk regions (`storage_opt`, 40 GiB minimum), and with the user that `vultr_setup` creates (the test used the key of the user `stardust-pruebas`).
- **The witness on Google Cloud without telemetry**, and with `dns`. And that exactly the three roles of `requirements` are enough: the test account also had `compute.publicIpAdmin`.
- The witness disk over weeks, with real data: how much space each cluster really takes once compacted.
- Email alerts: only ntfy was tested.
- The disk and memory rules of a node with a node that is really full.
