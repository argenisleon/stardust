import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { estimate, formatEstimate } from "../src/cost.js";
import { describePlatform, platformNeeds } from "../src/platform.js";
import { witnessRequirements } from "../src/requirements.js";
import { parseSpec } from "../src/spec.js";
import { exporter, exporterChanges, installTelemetry, removeTelemetry, scrapeConfig, TELEMETRY, telemetryManifests, telemetryWitness, watcherManifests } from "../src/telemetry.js";
import { cloudInit } from "../src/witness/boot.js";
import { compileWitness, witnessCost } from "../src/witness/compile.js";
import { parseWitness, telemetryKeys, witnessSettings } from "../src/witness/spec.js";
import { alertRound, alertRules, type AlertRow } from "../src/witness/alerts.js";
import { diskAlert, DISK_ALERT } from "../src/witness/server.js";
import { diskWarning, formatSamples, openTelemetry, queryTelemetry } from "../src/witness/telemetry-client.js";
import { dashboard, telemetryFiles, TELEMETRY_RELEASES } from "../src/witness/telemetry.js";
import { tempDir } from "./tmp.js";

type Obj = Record<string, any>;

const witness = (extra = "telemetry: {}", provider = "digitalocean") => parseWitness(`witness:\n  name: w\n  provider: ${provider}\n  region: nyc3\n  ${extra}\n`);
const cluster = (platform = "{ telemetry: { witness: w.yaml } }") => parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
platform: ${platform}`);
const endpoint = { url: "https://203.0.113.9", ca: "-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n" };

test("witness spec: telemetry has a disk and a retention, and not on Hetzner", () => {
  const alerts = { enabled: true, diskPercent: 85, memoryPercent: 90, restarts: 3 };
  assert.deepEqual(witness().telemetry, { disk: 20, retention: 30, logs: { retention: 14 }, alerts });
  assert.deepEqual(witness("telemetry: { disk: 50, retention: 90, alerts: { diskPercent: 70 } }").telemetry, { disk: 50, retention: 90, logs: { retention: 14 }, alerts: { ...alerts, diskPercent: 70 } });
  assert.throws(() => witness("telemetry: { alerts: { diskPercent: 20 } }"));
  assert.throws(() => witness("telemetry: { disk: 5 }"));
  assert.throws(() => witness("telemetry: { retention: 1 }"));
  assert.throws(() => witness("telemetry: {}", "hetzner"), /not available on a Hetzner witness yet/);
  assert.equal(witness("").telemetry, undefined);
});

test("cluster spec: platform.telemetry names a witness spec next to it, and needs the backup password", () => {
  assert.equal(cluster().platform?.telemetry?.witness, "w.yaml");
  assert.throws(() => cluster("{ telemetry: { witness: /etc/w.yaml } }"), /from the folder of this spec/);
  assert.throws(() => platformNeeds(cluster(), {}), /STARDUST_BACKUP_PASSWORD/);
  assert.equal(platformNeeds(cluster(), { STARDUST_BACKUP_PASSWORD: "pw" }), undefined);
});

test("the plan says what telemetry adds, and the estimate what the witness costs apart", () => {
  assert.match(describePlatform(cluster()).join(), /port named metrics, an exporter for each MySQL and Redis, kept by a watcher/);
  assert.doesNotMatch(describePlatform(cluster("{ telemetry: { witness: w.yaml, metricsPorts: false, exporters: false } }")).join(), /exporter|port named/);
  assert.match(formatEstimate(estimate(cluster())), /witness that keeps the metrics \(w\.yaml\), on DigitalOcean about 12\.00 USD a month .*20 GiB: 14\.00/);
  assert.doesNotMatch(formatEstimate(estimate(cluster("{ storage: true }"))), /witness/);
});

test("telemetryWitness: reads the witness from the folder of the cluster's spec, and wants telemetry on it", async () => {
  const dir = tempDir("telemetry-");
  writeFileSync(path.join(dir, "w.yaml"), "witness: { name: w, provider: digitalocean, region: nyc3, telemetry: {} }\n");
  writeFileSync(path.join(dir, "plain.yaml"), "witness: { name: p, provider: digitalocean, region: nyc3 }\n");
  assert.equal((await telemetryWitness(cluster(), dir)).name, "w");
  await assert.rejects(telemetryWitness(cluster("{ telemetry: { witness: plain.yaml } }"), dir), /keeps no telemetry/);
  await assert.rejects(telemetryWitness(cluster("{ telemetry: { witness: gone.yaml } }"), dir), /not there next to the spec/);
});

test("telemetry keys: one writes, the other reads, both from the backup password and apart from the others", () => {
  const { ingest, view } = telemetryKeys("pw");
  assert.notEqual(ingest, view);
  assert.notEqual(ingest, telemetryKeys("other").ingest);
  const env = { STARDUST_BACKUP_PASSWORD: "pw", STARDUST_NTFY_URL: "https://ntfy.sh/x" };
  const { file } = witnessSettings(env, witness());
  assert.ok(file.includes(`INGEST_KEY='${ingest}'`) || file.includes(`INGEST_KEY=${ingest}`), file);
  assert.ok(file.includes(view));
  assert.ok(!/='?pw'?$/m.test(file));
  assert.ok(!witnessSettings(env, witness("")).file.includes("INGEST_KEY"));
});

test("compileWitness: with telemetry, a bigger machine and a volume of its own that outlives it", () => {
  const w = witness("telemetry: { disk: 40 }");
  const tf = compileWitness(w) as Obj;
  const volume = tf.resource.digitalocean_volume.telemetry;
  assert.deepEqual([volume.name, volume.size, volume.initial_filesystem_type], ["stardust-telemetry-w", 40, "ext4"]);
  const droplet = tf.resource.digitalocean_droplet.this;
  assert.equal(droplet.size, "s-1vcpu-2gb");
  assert.deepEqual(droplet.volume_ids, ["${digitalocean_volume.telemetry.id}"]);
  // Only 443 is open: VictoriaMetrics and Grafana listen on the machine alone.
  const ports = tf.resource.digitalocean_firewall.this.inbound_rule.map((r: Obj) => r.port_range);
  assert.ok(!ports.includes("8428") && !ports.includes("3000"));

  const plain = compileWitness(witness("")) as Obj;
  assert.equal(plain.resource.digitalocean_volume, undefined);
  assert.equal(plain.resource.digitalocean_droplet.this.size, "s-1vcpu-1gb");
  assert.equal(plain.resource.digitalocean_droplet.this.volume_ids, undefined);
});

test("witnessCost: the bigger machine and the volume", () => {
  const cost = witnessCost(witness("telemetry: { disk: 40 }"));
  assert.equal(cost.monthly, 12 + 4);
  assert.match(cost.lines.join("\n"), /volume of 40 GiB for the metrics and logs: 4\.00/);
  assert.equal(witnessCost(witness("")).monthly, 6);
});

test("cloudInit: VictoriaMetrics and Grafana checked against their digests, listening on the machine alone", () => {
  const w = witness("telemetry: { retention: 90 }");
  const files = new Map(telemetryFiles(w).map(([p, content]) => [p, content]));
  const setup = files.get("/opt/stardust-witness/telemetry-setup.sh")!;
  for (const r of Object.values(TELEMETRY_RELEASES)) {
    assert.match(r.sha256, /^[0-9a-f]{64}$/);
    assert.ok(setup.includes(r.url) && setup.includes(`echo '${r.sha256}`), r.url);
  }
  assert.match(setup, /^DEVICE=\/dev\/disk\/by-id\/scsi-0DO_Volume_stardust-telemetry-w$/m);
  // A bigger disk replaces the machine, whose setup grows the filesystem: without it the volume grew but its room did not.
  assert.ok(setup.indexOf('resize2fs "$DEVICE"') > setup.indexOf("mount /var/lib/stardust-telemetry"));
  assert.notEqual(cloudInit(witness("telemetry: { disk: 20 }")), cloudInit(witness("telemetry: { disk: 30 }")));
  const vm = files.get("/etc/systemd/system/victoria-metrics.service")!;
  assert.match(vm, /-retentionPeriod=90d/);
  assert.match(vm, /-httpListenAddr=127\.0\.0\.1:8428/);
  assert.match(files.get("/etc/systemd/system/grafana-server.service.d/stardust.conf")!, /GF_SERVER_HTTP_ADDR=127\.0\.0\.1/);
  const doc = YAML.parse(cloudInit(w)) as { runcmd: string[][] };
  assert.deepEqual(doc.runcmd.find((c) => c.includes("/opt/stardust-witness/telemetry-setup.sh")), ["sh", "/opt/stardust-witness/telemetry-setup.sh"]);
  assert.ok(!cloudInit(witness("")).includes("telemetry"));
});

test("dashboard: every panel reads the chosen clusters, and the grid does not overlap", () => {
  const d = dashboard() as Obj;
  const panels = d.panels.filter((p: Obj) => p.type === "timeseries");
  assert.ok(panels.length >= 15);
  for (const p of panels) for (const t of p.targets) assert.match(t.expr, /cluster=~"\$cluster"/, p.title);
  const cells = new Set<string>();
  for (const p of d.panels as Obj[]) {
    for (let x = p.gridPos.x; x < p.gridPos.x + p.gridPos.w; x++) {
      for (let y = p.gridPos.y; y < p.gridPos.y + p.gridPos.h; y++) {
        assert.ok(!cells.has(`${x},${y}`), `${p.title} overlaps`);
        cells.add(`${x},${y}`);
      }
    }
  }
});

test("telemetryManifests: vmagent writes with the key that only writes, trusting the witness's certificate", () => {
  const items = telemetryManifests("shop", endpoint, "ingest-key") as Obj[];
  const ns = items.find((i) => i.kind === "Namespace")!;
  assert.equal(ns.metadata.name, TELEMETRY.namespace);
  assert.equal(items.find((i) => i.kind === "Secret")!.stringData.ingest, "ingest-key");
  const config = items.find((i) => i.kind === "ConfigMap" && i.metadata.name === "vmagent")!;
  assert.equal(config.data["ca.crt"], endpoint.ca);
  const vmagent = items.find((i) => i.kind === "Deployment" && i.metadata.name === "vmagent")!;
  const args: string[] = vmagent.spec.template.spec.containers[0].args;
  assert.ok(args.includes("-remoteWrite.url=https://203.0.113.9/api/v1/write"));
  assert.ok(args.includes("-remoteWrite.label=cluster=shop"));
  assert.ok(args.includes("-remoteWrite.bearerTokenFile=/key/ingest"));
  assert.ok(!JSON.stringify(vmagent).includes("ingest-key"));
  // Every image is pinned by digest.
  for (const image of JSON.stringify(items).match(/"image":"[^"]+"/g)!) assert.match(image, /@sha256:[0-9a-f]{64}"$/);
  // With the only worker down they move to the control plane and keep reporting.
  for (const name of ["vmagent", "kube-state-metrics"]) {
    const tolerations = items.find((i) => i.kind === "Deployment" && i.metadata.name === name)!.spec.template.spec.tolerations;
    assert.ok(tolerations.some((t: Obj) => t.key === "node-role.kubernetes.io/control-plane"), name);
    assert.ok(tolerations.some((t: Obj) => t.key === "node.kubernetes.io/unreachable" && t.tolerationSeconds === 30), name);
  }
  // kube-state-metrics never lists secrets.
  const ksm = items.find((i) => i.kind === "ClusterRole" && i.metadata.name === "stardust-kube-state-metrics")!;
  assert.ok(!JSON.stringify(ksm.rules).includes("secrets"));
  const jobs = (scrapeConfig().scrape_configs as Obj[]).map((j) => j.job_name);
  assert.deepEqual(jobs, ["node", "kubelet", "cadvisor", "kube-state-metrics", "databases", "apps", "metrics-ports"]);
});

test("metrics-ports: any port named metrics, but annotated pods and the namespaces with jobs of their own", () => {
  const job = (scrapeConfig().scrape_configs as Obj[]).find((j) => j.job_name === "metrics-ports")!;
  const rule = (label: string) => job.relabel_configs.find((r: Obj) => r.source_labels[0] === label);
  assert.deepEqual([rule("__meta_kubernetes_pod_container_port_name").regex, rule("__meta_kubernetes_pod_container_port_name").action], ["metrics", "keep"]);
  assert.equal(rule("__meta_kubernetes_pod_annotation_prometheus_io_scrape").action, "drop");
  assert.ok("false".match(new RegExp(`^(?:${rule("__meta_kubernetes_pod_annotation_prometheus_io_scrape").regex})$`)));
  assert.equal(rule("__meta_kubernetes_namespace").regex, `${TELEMETRY.namespace}|${TELEMETRY.databases}`);
  // Turned off in the spec, the job is not there.
  const off = cluster("{ telemetry: { witness: w.yaml, metricsPorts: false, exporters: false } }").platform!.telemetry!;
  assert.deepEqual([off.metricsPorts, off.exporters], [false, false]);
  assert.ok(!(scrapeConfig({ metricsPorts: false, exporters: true }).scrape_configs as Obj[]).some((j) => j.job_name === "metrics-ports"));
  assert.deepEqual([cluster().platform!.telemetry!.metricsPorts, cluster().platform!.telemetry!.exporters], [true, true]);
});

test("exporter: reads each database with the password of its own secret, on a port named metrics", () => {
  const mysql = exporter({ engine: "mysql", name: "shop" }) as Obj;
  const c = mysql.spec.template.spec.containers[0];
  assert.equal(mysql.metadata.namespace, TELEMETRY.databases);
  assert.deepEqual(c.env[0].valueFrom.secretKeyRef, { name: "shop-app", key: "root-password" });
  assert.equal(c.ports[0].name, "metrics");
  assert.equal(mysql.spec.template.metadata.labels["stardust.dev/database"], "shop");
  const redis = exporter({ engine: "redis", name: "queue" }) as Obj;
  const r = redis.spec.template.spec.containers[0];
  assert.deepEqual(r.env.find((e: Obj) => e.name === "REDIS_PASSWORD").valueFrom.secretKeyRef, { name: "queue-redis", key: "password" });
  assert.equal(redis.metadata.labels[TELEMETRY.exporterLabel], "redis");
});

/** A cluster with these statefulsets and exporters, keeping what kubectl is asked. */
function kube(sets: Obj[], exporters: string[] = [], hasNamespace = true) {
  const calls: string[][] = [];
  const applied: Obj[] = [];
  const list = (items: Obj[]) => JSON.stringify({ items });
  const run = async (args: string[], stdin?: string) => {
    calls.push(args);
    if (args[0] === "apply") applied.push(...(JSON.parse(stdin!) as { items: Obj[] }).items);
    if (args[0] === "get" && args[1] === "statefulsets") return list(sets);
    if (args[0] === "get" && args[1] === "deployments") return list(exporters.map((name) => ({ metadata: { name } })));
    if (args[0] === "get" && args[1] === "namespace") return hasNamespace ? `namespace/${TELEMETRY.namespace}` : "";
    return "";
  };
  return { run, calls, applied };
}

test("installTelemetry: an exporter per MySQL and Redis, and the ones of databases that are gone are deleted", async () => {
  const k = kube([
    { metadata: { name: "shop", labels: { "stardust.dev/mysql": "shop" } } },
    { metadata: { name: "queue", labels: { "stardust.dev/redis": "queue" } } },
    { metadata: { name: "other" } },
  ], ["shop-exporter", "old-exporter"]);
  const lines = await installTelemetry(cluster(), witness(), k.run, { endpoint, password: "pw" });
  const exporters = k.applied.filter((i) => i.kind === "Deployment" && i.metadata.namespace === TELEMETRY.databases).map((i) => i.metadata.name);
  assert.deepEqual(exporters, ["shop-exporter", "queue-exporter"]);
  assert.equal(k.applied.find((i) => i.kind === "Secret")!.stringData.ingest, telemetryKeys("pw").ingest);
  assert.deepEqual(k.calls.find((c) => c[0] === "delete"), ["delete", "deployment", "old-exporter", "-n", TELEMETRY.databases, "--ignore-not-found"]);
  assert.match(lines[0]!, /with exporters for shop, queue/);
});

test("installTelemetry: a node that is down does not fail it, and it says node-exporter is missing there", async () => {
  const k = kube([]);
  const run = async (args: string[], stdin?: string) => {
    if (args.join(" ").startsWith("rollout status daemonset/node-exporter")) throw new Error("timed out waiting for the condition");
    return k.run(args, stdin);
  };
  const lines = await installTelemetry(cluster(), witness(), run, { endpoint, password: "pw" });
  assert.match(lines[0]!, /node-exporter does not run on every node yet/);
});

test("installTelemetry: the watcher comes with the exporters, and without them neither is left", async () => {
  const on = kube([{ metadata: { name: "shop", labels: { "stardust.dev/mysql": "shop" } } }]);
  await installTelemetry(cluster(), witness(), on.run, { endpoint, password: "pw" });
  assert.ok(on.applied.some((i) => i.kind === "Deployment" && i.metadata.name === TELEMETRY.watcher));
  const off = kube([{ metadata: { name: "shop", labels: { "stardust.dev/mysql": "shop" } } }], ["shop-exporter"]);
  const lines = await installTelemetry(cluster("{ telemetry: { witness: w.yaml, exporters: false } }"), witness(), off.run, { endpoint, password: "pw" });
  assert.ok(!off.applied.some((i) => i.metadata.namespace === TELEMETRY.databases || i.metadata.name === TELEMETRY.watcher));
  const deletes = off.calls.filter((c) => c[0] === "delete").map((c) => c.join(" "));
  assert.ok(deletes[0]!.startsWith(`delete deployment ${TELEMETRY.watcher}`), "the watcher goes first, so it does not put them back");
  assert.ok(deletes.some((d) => d.includes(`-l ${TELEMETRY.exporterLabel}`)));
  assert.match(lines[0]!, /without exporters/);
});

test("watcher: may only list statefulsets and make or delete deployments of the databases, never read their secrets", () => {
  const items = watcherManifests() as Obj[];
  const role = items.find((i) => i.kind === "Role")!;
  assert.equal(role.metadata.namespace, TELEMETRY.databases);
  assert.ok(!JSON.stringify(role.rules).includes("secrets"));
  assert.ok(!items.some((i) => i.kind === "ClusterRole"));
  assert.equal(items.find((i) => i.kind === "RoleBinding")!.subjects[0].namespace, TELEMETRY.namespace);
  const pod = items.find((i) => i.kind === "Deployment")!.spec.template.spec;
  assert.deepEqual(pod.containers[0].command, ["tini", "--", "bun", "src/exporters-main.ts"]);
  assert.match(pod.containers[0].image, /stardust-agent:/);
});

test("exporterChanges: one for each MySQL and Redis that has none, and the ones whose database is gone", () => {
  const list = (items: Obj[]) => JSON.stringify({ items });
  const sets = list([
    { metadata: { name: "shop", labels: { "stardust.dev/mysql": "shop" } } },
    { metadata: { name: "queue", labels: { "stardust.dev/redis": "queue" } } },
    { metadata: { name: "tienda-1", labels: { "cnpg.io/cluster": "tienda" } } },
  ]);
  const { create, remove } = exporterChanges(sets, list([{ metadata: { name: "shop-exporter" } }, { metadata: { name: "old-exporter" } }]));
  assert.deepEqual(create.map((d: Obj) => d.metadata.name), ["queue-exporter"]);
  assert.deepEqual(create[0], exporter({ engine: "redis", name: "queue" }));
  assert.deepEqual(remove, ["old-exporter"]);
  assert.deepEqual(exporterChanges(list([]), list([])), { create: [], remove: [] });
});

test("removeTelemetry: takes it out once, and says the metrics stay on the witness", async () => {
  const k = kube([]);
  assert.match((await removeTelemetry(k.run)).join(), /stay on the witness/);
  assert.ok(k.calls.some((c) => c.join(" ").startsWith(`delete namespace ${TELEMETRY.namespace}`)));
  const none = kube([], [], false);
  assert.deepEqual(await removeTelemetry(none.run), []);
  assert.equal(none.calls.length, 1);
});

test("formatSamples: one line per series, with its labels and its last value", () => {
  assert.match(formatSamples([]), /No data/);
  assert.equal(formatSamples([{ metric: { __name__: "up", cluster: "shop" }, value: [1, "1"] }]), 'up{cluster="shop"} 1');
  assert.equal(formatSamples([{ metric: { cluster: "shop" }, values: [[1, "2"], [2, "3"]] }]), '{cluster="shop"} 3');
});

test("queryTelemetry: asks with the key that reads, and says why it fails", async () => {
  const seen: { url: string; auth: string | null }[] = [];
  const request = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: new Headers(init.headers).get("authorization") });
    if (url.includes("bad")) return Response.json({ status: "error", error: "parse error" }, { status: 422 });
    return Response.json({ status: "success", data: { result: [{ metric: { __name__: "up", cluster: "shop" }, value: [1, "1"] }] } });
  }) as unknown as typeof fetch;
  const find = async () => endpoint;
  assert.equal(await queryTelemetry(witness(), "pw", "up", { find, request }), 'up{cluster="shop"} 1');
  assert.deepEqual(seen.find((r) => r.url.includes("/api/v1/query")), { url: "https://203.0.113.9/api/v1/query?query=up", auth: `Bearer ${telemetryKeys("pw").view}` });
  assert.ok(seen.some((r) => r.url === "https://203.0.113.9/telemetry/disk" && r.auth === `Bearer ${telemetryKeys("pw").view}`));
  await assert.rejects(queryTelemetry(witness(), "pw", "bad(", { find, request }), /parse error/);
  await assert.rejects(queryTelemetry(witness(""), "pw", "up", { find, request }), /keeps no telemetry/);
  const forbidden = (async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(queryTelemetry(witness(), "pw", "up", { find, request: forbidden }), /another STARDUST_BACKUP_PASSWORD/);
});

test("a nearly full volume of metrics: the witness warns once and says when it is over, and queries say it", async () => {
  assert.equal(diskAlert(false, 89, 90, 85), null);
  const full = diskAlert(false, 97, 90, 85)!;
  assert.equal(full.full, true);
  assert.match(full.subject, /al 97 %/);
  assert.match(full.text, /disk en el spec del testigo/);
  assert.equal(diskAlert(true, 95, 90, 85), null, "said once");
  assert.equal(diskAlert(true, 87, 90, 85), null, "not over until it is clearly below");
  assert.equal(diskAlert(true, 40, 90, 85)!.full, false);
  assert.equal(diskWarning(undefined), "");
  assert.equal(diskWarning({ usedPercent: DISK_ALERT - 1, freeBytes: 1 }), "");
  assert.match(diskWarning({ usedPercent: 100, freeBytes: 4 * 1048576 }), /100% full \(4 MiB free\).*bigger disk/);
  const request = (async (url: string) => (url.endsWith("/telemetry/disk")
    ? Response.json({ usedPercent: 100, freeBytes: 0 })
    : Response.json({ status: "success", data: { result: [] } }))) as unknown as typeof fetch;
  assert.match(await queryTelemetry(witness(), "pw", "up", { find: async () => endpoint, request }), /^Warning: the witness's volume of metrics is 100% full[^]*No data/);
});

test("alertRules: the thresholds of the spec, and a rule for each piece", () => {
  const rules = alertRules({ diskPercent: 70, memoryPercent: 80, restarts: 5 });
  assert.deepEqual(rules.map((r) => r.name), ["cluster-silent", "node-disk", "volume", "node-memory", "node-not-ready", "database-down", "restarts", "replicas"]);
  const by = (name: string) => rules.find((r) => r.name === name)!;
  assert.match(by("node-disk").query, /> 70$/);
  assert.match(by("node-memory").query, /> 80$/);
  assert.match(by("restarts").query, />= 5$/);
  // A new deployment has no ten minutes of history: the rule itself waits them (it fired at 3 minutes).
  assert.equal(by("replicas").minutes, 10);
  assert.doesNotMatch(by("replicas").query, /over_time/);
  // The witness gets them as a file, and none when they are off.
  const file = (extra: string) => telemetryFiles(witness(extra)).find(([p]) => p.endsWith("alerts.json"));
  assert.deepEqual(JSON.parse(file("telemetry: {}")![1]).length, 8);
  assert.equal(file("telemetry: { alerts: { enabled: false } }"), undefined);
});

test("alertRound: told after two minutes, once, grouped by cluster, and again when it has been over two minutes", () => {
  const rules = alertRules({ diskPercent: 85, memoryPercent: 90, restarts: 3 });
  const vol = (cluster: string, pvc: string, value: number) => ({ rule: "volume", labels: { cluster, namespace: "databases", persistentvolumeclaim: pvc }, value });
  const mark = (rows: AlertRow[], keys: string[], told: boolean) => rows.map((r) => (keys.includes(r.key) ? { ...r, told } : r));
  let r = alertRound([], [vol("shop", "data-cola-0", 91)], rules);
  assert.deepEqual(r.messages, [], "a spike says nothing");
  r = alertRound(r.rows, [vol("shop", "data-cola-0", 92), vol("shop", "data-tienda-0", 88)], rules);
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0]!.subject, "[stardust] shop: volumen por encima del 85 %");
  assert.match(r.messages[0]!.text, /databases data-cola-0: 92 %/);
  assert.doesNotMatch(r.messages[0]!.text, /tienda/, "the other held one minute only");
  let rows = mark(r.rows, r.messages[0]!.keys, true);
  r = alertRound(rows, [vol("shop", "data-cola-0", 93), vol("shop", "data-tienda-0", 88), vol("other", "x", 99)], rules);
  assert.deepEqual(r.messages.map((m) => m.subject), ["[stardust] shop: volumen por encima del 85 %"]);
  assert.doesNotMatch(r.messages[0]!.text, /cola/, "told once");
  rows = mark(r.rows, r.messages[0]!.keys, true);
  // Over: a minute without it is not enough, two are.
  r = alertRound(rows, [vol("other", "x", 99)], rules);
  assert.ok(!r.messages.some((m) => m.kind === "over"));
  r = alertRound(r.rows, [vol("other", "x", 99)], rules);
  const over = r.messages.find((m) => m.kind === "over")!;
  assert.equal(over.subject, "[stardust] shop: volumen por encima del 85 % (resuelto)");
  assert.equal(over.keys.length, 2);
  // Not sent: the rows stay as they were, to try again next minute.
  const again = alertRound(r.rows, [vol("other", "x", 99)], rules);
  assert.ok(again.messages.some((m) => m.kind === "over"));

  // Each rule waits its own minutes: ten for missing replicas, one for a silent cluster.
  const rep = { rule: "replicas", labels: { cluster: "shop", namespace: "default", deployment: "crash" }, value: 1 };
  let waiting: AlertRow[] = [];
  for (let minute = 1; minute <= 10; minute++) {
    const round = alertRound(waiting, [rep], rules);
    assert.equal(round.messages.length, minute === 10 ? 1 : 0, `minute ${minute}`);
    waiting = round.rows;
  }
  const silent = alertRound([], [{ rule: "cluster-silent", labels: { cluster: "shop" }, value: 240 }], rules);
  assert.equal(silent.messages[0]!.subject, "[stardust] shop: el clúster dejó de enviar métricas");
  assert.equal(silent.messages[0]!.text, "Desde hace 1 minuto:\n- 240 s sin métricas");
});

test("openTelemetry: only the address it gives opens Grafana, which gets the key; the browser never sees it", async () => {
  const seen: { url: string; auth: string | null; cookie: string | null }[] = [];
  const request = (async (url: string, init: RequestInit) => {
    const h = new Headers(init.headers);
    seen.push({ url, auth: h.get("authorization"), cookie: h.get("cookie") });
    return new Response("grafana", { status: 302, headers: { location: "https://203.0.113.9/grafana/login" } });
  }) as unknown as typeof fetch;
  const page = await openTelemetry(witness(), "pw", { find: async () => endpoint, request });
  try {
    const base = new URL(page.url).origin;
    assert.equal((await fetch(`${base}/grafana/`)).status, 403);
    assert.equal((await fetch(`${base}/open/wrong`, { redirect: "manual" })).status, 403);
    const open = await fetch(page.url, { redirect: "manual" });
    assert.equal(open.status, 302);
    const cookie = open.headers.get("set-cookie")!.split(";")[0]!;
    assert.ok(!cookie.includes(telemetryKeys("pw").view));
    const res = await fetch(`${base}/grafana/d/stardust/stardust?orgId=1`, { headers: { cookie }, redirect: "manual" });
    assert.equal(res.headers.get("location"), "/grafana/login");
    assert.deepEqual(seen, [{ url: "https://203.0.113.9/grafana/d/stardust/stardust?orgId=1", auth: `Bearer ${telemetryKeys("pw").view}`, cookie: null }]);
    assert.equal((await fetch(`${base}/api/v1/query`, { headers: { cookie } })).status, 404);
  } finally {
    page.close();
  }
});

test("witnessRequirements: telemetry needs the token to make and attach volumes", () => {
  const perms = witnessRequirements(witness())[0]!.permissions;
  assert.ok(perms.includes("block_storage: create, read, update, delete"));
  assert.ok(!witnessRequirements(witness(""))[0]!.permissions.some((p) => p.startsWith("block_storage")));
});
