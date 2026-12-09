import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { redact } from "../src/redact.js";
import { describePlatform } from "../src/platform.js";
import { parseSpec } from "../src/spec.js";
import { installTelemetry, removeTelemetry, TELEMETRY, telemetryManifests } from "../src/telemetry.js";
import { LOGS, vectorConfig } from "../src/telemetry-logs.js";
import { alertRules } from "../src/witness/alerts.js";
import { cloudInit } from "../src/witness/boot.js";
import { witnessCost } from "../src/witness/compile.js";
import { formatLogs, queryLogs, sinceToStart } from "../src/witness/logs-client.js";
import { parseWitness, telemetryKeys, witnessSettings } from "../src/witness/spec.js";
import { dashboard, telemetryFiles, TELEMETRY_RELEASES } from "../src/witness/telemetry.js";
import { tempDir } from "./tmp.js";

type Obj = Record<string, any>;

const witness = (telemetry = "{}") => parseWitness(`witness:\n  name: w\n  provider: digitalocean\n  region: nyc1\n  telemetry: ${telemetry}\n`);
const cluster = (telemetry = "{ witness: w.yaml }") => parseSpec(`
name: shop
provider: digitalocean
region: nyc1
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 1 }]
platform: { telemetry: ${telemetry} }`);
const endpoint = { url: "https://203.0.113.9", ca: "-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n" };

test("witness spec: logs come with telemetry for 14 days, can be turned off, and their alert is off unless given", () => {
  assert.deepEqual(witness().telemetry!.logs, { retention: 14 });
  assert.deepEqual(witness("{ logs: { retention: 3 } }").telemetry!.logs, { retention: 3 });
  assert.equal(witness("{ logs: false }").telemetry!.logs, false);
  assert.throws(() => witness("{ logs: { retention: 0 } }"));
  assert.equal(witness().telemetry!.alerts.logErrors, undefined);
  assert.deepEqual(witness("{ alerts: { logErrors: {} } }").telemetry!.alerts.logErrors, { perMinute: 100, minutes: 5 });
  assert.throws(() => witness("{ logs: false, alerts: { logErrors: {} } }"), /need the logs/);
  assert.equal(parseSpec(`name: s\nprovider: digitalocean\nregion: nyc1\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 1 }]\nplatform: { telemetry: { witness: w.yaml } }`).platform!.telemetry!.logs, true);
});

test("witness: VictoriaLogs checked against its digest, on the machine alone, in at most half the volume", () => {
  const files = new Map(telemetryFiles(witness("{ disk: 40, logs: { retention: 7 } }")).map(([p, c]) => [p, c]));
  const unit = files.get("/etc/systemd/system/victoria-logs.service")!;
  assert.match(unit, /-retentionPeriod=7d/);
  assert.match(unit, /-retention\.maxDiskSpaceUsageBytes=20GiB/);
  assert.match(unit, /-httpListenAddr=127\.0\.0\.1:9428/);
  assert.match(unit, /^User=victorialogs$/m);
  assert.match(unit, /^ReadWritePaths=\/var\/lib\/stardust-telemetry\/vl$/m);
  const setup = files.get("/opt/stardust-witness/telemetry-setup.sh")!;
  for (const r of [TELEMETRY_RELEASES.victoriaLogs, TELEMETRY_RELEASES.logsPlugin]) assert.ok(setup.includes(`echo '${r.sha256}`) && setup.includes(r.url), r.url);
  // The plugin is in place before Grafana starts.
  assert.ok(setup.indexOf("unzip -q /tmp/vl-plugin.zip") < setup.indexOf("systemctl restart grafana-server"));
  assert.match(files.get("/etc/stardust-witness/grafana/datasources/stardust-logs.yaml")!, /type: victoriametrics-logs-datasource\n\s+access: proxy\n\s+url: http:\/\/127\.0\.0\.1:9428/);
  const off = new Map(telemetryFiles(witness("{ logs: false }")).map(([p, c]) => [p, c]));
  assert.ok(!off.has("/etc/systemd/system/victoria-logs.service"));
  assert.ok(!off.get("/opt/stardust-witness/telemetry-setup.sh")!.includes("victoria-logs"));
  // DigitalOcean and Vultr take at most 64 KiB of user data.
  assert.ok(cloudInit(witness("{ alerts: { logErrors: {} } }")).length < 48 * 1024);
});

test("witness: the server gets LOGS only when it keeps them; the plan and the cost say so", () => {
  const env = { STARDUST_BACKUP_PASSWORD: "pw", STARDUST_NTFY_URL: "https://ntfy.sh/x" };
  assert.match(witnessSettings(env, witness()).file, /^LOGS='1'$/m);
  assert.doesNotMatch(witnessSettings(env, witness("{ logs: false }")).file, /LOGS/);
  assert.match(witnessCost(witness()).lines.join("\n"), /for the metrics and logs/);
});

test("dashboard: a row of logs filtered by the chosen clusters, without overlapping, only when kept", () => {
  const d = dashboard(true) as Obj;
  const logs = (d.panels as Obj[]).filter((p) => p.datasource?.uid === "stardust-logs");
  assert.deepEqual(logs.map((p) => p.type), ["timeseries", "timeseries", "logs"]);
  for (const p of logs) for (const t of p.targets) assert.match(t.expr, /^cluster:~"\$\{cluster:regex\}"/, p.title);
  assert.ok(d.templating.list.some((v: Obj) => v.name === "logs" && v.type === "textbox"));
  const cells = new Set<string>();
  for (const p of d.panels as Obj[]) {
    for (let x = p.gridPos.x; x < p.gridPos.x + p.gridPos.w; x++) {
      for (let y = p.gridPos.y; y < p.gridPos.y + p.gridPos.h; y++) {
        assert.ok(!cells.has(`${x},${y}`), `${p.title} overlaps`);
        cells.add(`${x},${y}`);
      }
    }
  }
  assert.equal(new Set((d.panels as Obj[]).map((p) => p.id)).size, d.panels.length, "ids are unique");
  assert.ok(!JSON.stringify(dashboard(false)).includes("stardust-logs"));
});

test("alertRules: error lines per app only when asked, asked of VictoriaLogs", () => {
  const base = { diskPercent: 85, memoryPercent: 90, restarts: 3 };
  assert.ok(!alertRules(base).some((r) => r.source === "logs"));
  const rule = alertRules({ ...base, logErrors: { perMinute: 50, minutes: 4 } }).find((r) => r.name === "log-errors")!;
  assert.equal(rule.source, "logs");
  assert.equal(rule.minutes, 4);
  assert.deepEqual(rule.labels, ["app"]);
  assert.match(rule.query, /^_time:1m .*\| stats by \(cluster, app\) count\(\) as errors \| filter errors:>50$/);
});

test("redact: passwords, tokens, Authorization headers and passwords in URLs", () => {
  const line = 'POST /login password=hunter2 token: abc123 Authorization: Bearer eyJhbGciOi.xyz {"api_key":"k-9","password":"p"} mysql://root:s3cr3t@db:3306/app ok';
  assert.equal(redact(line), 'POST /login password=[REDACTED] token: [REDACTED] Authorization: Bearer [REDACTED] {"api_key":"[REDACTED]","password":"[REDACTED]"} mysql://root:[REDACTED]@db:3306/app ok');
  assert.equal(redact("PASSWORD=x&DB_PASSWORD=y Basic"), "PASSWORD=[REDACTED]&DB_PASSWORD=[REDACTED] Basic");
  assert.equal(redact("GET /health 200 in 3 ms"), "GET /health 200 in 3 ms");
  assert.equal(redact("https://example.com/path@v1"), "https://example.com/path@v1");
});

test("vector: every pod's logs but its own, redacted, sent with the key that only writes, buffered on the node", () => {
  const items = telemetryManifests("shop", endpoint, "ingest-key") as Obj[];
  const ds = items.find((i) => i.kind === "DaemonSet" && i.metadata.name === LOGS.name)!;
  const pod = ds.spec.template.spec;
  const c = pod.containers[0];
  assert.match(c.image, /^docker\.io\/timberio\/vector:[\d.]+-distroless-libc@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(pod.volumes.find((v: Obj) => v.name === "key").secret, { secretName: "telemetry-key", items: [{ key: "ingest", path: "ingest" }] });
  assert.ok(c.volumeMounts.some((m: Obj) => m.name === "key" && m.mountPath === "/key"));
  assert.ok(!JSON.stringify(ds).includes("ingest-key"));
  assert.deepEqual(c.resources.requests, { cpu: "20m", memory: "64Mi" });
  assert.deepEqual(c.securityContext.capabilities, { drop: ["ALL"] });
  assert.equal(c.securityContext.readOnlyRootFilesystem, true);
  assert.deepEqual(pod.tolerations, [{ operator: "Exists" }]);
  assert.ok(pod.volumes.some((v: Obj) => v.hostPath?.path === "/var/log/pods"));
  assert.ok(pod.volumes.some((v: Obj) => v.hostPath?.path === LOGS.hostData));
  const role = items.find((i) => i.kind === "ClusterRole" && i.metadata.name === "stardust-vector")!;
  assert.deepEqual(role.rules, [{ apiGroups: [""], resources: ["pods", "namespaces", "nodes"], verbs: ["get", "list", "watch"] }]);
  const config = YAML.parse(items.find((i) => i.kind === "ConfigMap" && i.metadata.name === LOGS.name)!.data["vector.yaml"]) as Obj;
  assert.equal(config.sources.pods.extra_label_selector, "app.kubernetes.io/name!=vector");
  assert.equal(config.sources.pods.glob_minimum_cooldown_ms, 5000);
  const sink = config.sinks.witness;
  assert.equal(sink.uri, "https://203.0.113.9/insert/jsonline?_stream_fields=cluster,namespace,pod,container&_msg_field=_msg&_time_field=_time");
  // Vector 0.63 does not replace ${VAR}: the key is read from the secret's file.
  assert.deepEqual(config.secret, { telemetry: { type: "directory", path: "/key" } });
  assert.deepEqual(sink.auth, { strategy: "bearer", token: "SECRET[telemetry.ingest]" });
  assert.equal(sink.tls.ca_file, "/config/ca.crt");
  assert.deepEqual(sink.buffer, { type: "disk", max_size: 536_870_912, when_full: "drop_newest" });
  const vrl: string = config.transforms.redacted.source;
  assert.match(vrl, /"cluster": "shop"/);
  assert.equal((vrl.match(/replace_with\(msg, r'\(\?i\)/g) ?? []).length, 4);
  // No $ anywhere: nothing that looks like a variable of the environment.
  assert.ok(!YAML.stringify(config).includes("$"));
  // A new configuration rolls the pods.
  assert.notEqual(
    (telemetryManifests("shop", endpoint, "k") as Obj[]).find((i) => i.kind === "DaemonSet" && i.metadata.name === LOGS.name)!.spec.template.metadata.annotations["stardust.dev/config"],
    (telemetryManifests("other", endpoint, "k") as Obj[]).find((i) => i.kind === "DaemonSet" && i.metadata.name === LOGS.name)!.spec.template.metadata.annotations["stardust.dev/config"],
  );
  assert.ok(!(telemetryManifests("shop", endpoint, "k", { metricsPorts: true, exporters: true, logs: false }) as Obj[]).some((i) => i.metadata?.name === LOGS.name));
});

function kube() {
  const calls: string[][] = [];
  const applied: Obj[] = [];
  const run = async (args: string[], stdin?: string) => {
    calls.push(args);
    if (args[0] === "apply") applied.push(...(JSON.parse(stdin!) as { items: Obj[] }).items);
    if (args[0] === "get" && args[1] === "namespace") return `namespace/${TELEMETRY.namespace}`;
    return args[0] === "get" ? JSON.stringify({ items: [] }) : "";
  };
  return { run, calls, applied };
}

test("installTelemetry: logs when the witness keeps them and the cluster does not turn them off; else Vector is taken out", async () => {
  const on = kube();
  const lines = await installTelemetry(cluster(), witness(), on.run, { endpoint, password: "pw" });
  assert.ok(on.applied.some((i) => i.kind === "DaemonSet" && i.metadata.name === LOGS.name));
  assert.match(lines[0]!, /with the logs of every pod/);
  assert.match(describePlatform(cluster()).join(), /the logs of every pod/);
  for (const [spec, w] of [[cluster("{ witness: w.yaml, logs: false }"), witness()], [cluster(), witness("{ logs: false }")]] as const) {
    const off = kube();
    const said = await installTelemetry(spec, w, off.run, { endpoint, password: "pw" });
    assert.ok(!off.applied.some((i) => i.metadata?.name === LOGS.name));
    assert.ok(off.calls.some((c) => c.join(" ") === `delete daemonset,configmap,serviceaccount vector -n ${TELEMETRY.namespace} --ignore-not-found`));
    assert.doesNotMatch(said[0]!, /logs/);
  }
  const removed = kube();
  assert.match((await removeTelemetry(removed.run)).join(), /metrics and logs it sent stay on the witness/);
  assert.ok(removed.calls.some((c) => c.includes("stardust-vector")));
});

test("queryLogs: the newest lines since then with the key that reads, oldest first, redacted and cut", async () => {
  const seen: URL[] = [];
  const lines = [
    { _time: "2026-12-08T10:00:02Z", _msg: "second password=x", cluster: "shop", namespace: "apps", pod: "web-1", container: "web" },
    { _time: "2026-12-08T10:00:01Z", _msg: "first", cluster: "shop", namespace: "apps", pod: "web-1", container: "web" },
  ];
  const request = (async (url: string, init: RequestInit) => {
    seen.push(new URL(url));
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${telemetryKeys("pw").view}`);
    return new Response(url.includes("bad") ? "cannot parse" : lines.map((l) => JSON.stringify(l)).join("\n"), { status: url.includes("bad") ? 400 : 200 });
  }) as unknown as typeof fetch;
  const find = async () => endpoint;
  const out = await queryLogs(witness(), "pw", "app:=web", { since: "1h", limit: 2, find, request });
  assert.equal(out, "2026-12-08T10:00:01Z shop apps/web-1 [web] first\n2026-12-08T10:00:02Z shop apps/web-1 [web] second password=[REDACTED]\n(the last 2 lines; narrow the query or raise limit for more)");
  assert.equal(seen[0]!.pathname, "/select/logsql/query");
  assert.equal(seen[0]!.searchParams.get("query"), "app:=web");
  assert.equal(seen[0]!.searchParams.get("limit"), "2");
  assert.ok(Date.now() - Date.parse(seen[0]!.searchParams.get("start")!) - 3_600_000 < 60_000);
  await assert.rejects(queryLogs(witness(), "pw", "bad", { find, request }), /HTTP 400.*cannot parse/);
  await assert.rejects(queryLogs(witness("{ logs: false }"), "pw", "*", { find, request }), /keeps no logs/);
  const refused = (async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(queryLogs(witness(), "pw", "*", { find, request: refused }), /applied before it kept logs/);
  assert.match(formatLogs("", 100), /No logs/);
  // A stats pipe gives rows without a message: shown as their fields.
  assert.equal(formatLogs(JSON.stringify({ pod: "web-1", errors: "826" }), 100), '{"pod":"web-1","errors":"826"}');
  assert.match(formatLogs(JSON.stringify({ _msg: "x".repeat(2500) }), 100), /\.\.\. \(500 more characters\)$/);
  assert.equal(sinceToStart("2d", Date.parse("2026-12-08T00:00:00Z")), "2026-12-06T00:00:00.000Z");
  assert.throws(() => sinceToStart("yesterday"), /30m, 6h or 7d/);
});

/**
 * Vector's own test of the redaction, with the real binary when VECTOR_BIN points to it: its regular
 * expressions are Rust's, and replace() of VRL does not expand $1 (replace_with is used).
 */
test("vector test: the generated VRL redacts as redact() does", { skip: !process.env.VECTOR_BIN || !existsSync(process.env.VECTOR_BIN) }, async () => {
  const cfg = vectorConfig("shop", endpoint) as Obj;
  const dir = tempDir("vector-");
  const line = 'password=hunter2 Authorization: Bearer eyJhbGciOi.xyz mysql://root:s3cr3t@db/app';
  cfg.data_dir = dir;
  cfg.sources.pods = { type: "demo_logs", format: "shuffle", lines: ["x"] };
  cfg.sinks.witness = { type: "blackhole", inputs: ["redacted"] };
  cfg.tests = [{
    name: "redacts",
    inputs: [{ insert_at: "redacted", type: "log", log_fields: { message: line, "kubernetes.pod_name": "web-1" } }],
    outputs: [{ extract_from: "redacted", conditions: [{ type: "vrl", source: `assert_eq!(._msg, ${JSON.stringify(redact(line))})\nassert_eq!(.pod, "web-1")` }] }],
  }];
  const file = path.join(dir, "vector.yaml");
  writeFileSync(file, YAML.stringify(cfg));
  const p = Bun.spawnSync([process.env.VECTOR_BIN!, "test", file]);
  assert.equal(p.exitCode, 0, p.stdout.toString() + p.stderr.toString());
});
