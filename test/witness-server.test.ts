import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import tls from "node:tls";
import path from "node:path";
import { after, test } from "node:test";
import { pingKey } from "../src/monitor/check.js";
import { serverSource } from "../src/witness/server.js";
import { adminKey, telemetryKeys } from "../src/witness/spec.js";
import { tempDir } from "./tmp.js";

const KEY = pingKey("pw");
const fixtures = path.resolve("test/fixtures");
const cert = readFileSync(path.join(fixtures, "test-tls.crt"), "utf8");
const key = readFileSync(path.join(fixtures, "test-tls.key"), "utf8");

/** An SMTP server over TLS that takes every message and keeps it. */
function fakeSmtp() {
  const mails: { auth: string; from: string; to: string; data: string }[] = [];
  const server = tls.createServer({ cert, key }, (sock) => {
    sock.setEncoding("utf8");
    const mail = { auth: "", from: "", to: "", data: "" };
    let buf = "";
    let inData = false;
    sock.write("220 fake ESMTP\r\n");
    sock.on("data", (d: string) => {
      buf += d;
      for (let i; (i = buf.indexOf("\r\n")) >= 0; ) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") { inData = false; mails.push({ ...mail }); sock.write("250 queued\r\n"); } else mail.data += `${line}\n`;
          continue;
        }
        const [verb] = line.split(" ");
        if (verb === "EHLO") sock.write("250-fake\r\n250 AUTH PLAIN\r\n");
        else if (verb === "AUTH") { mail.auth = Buffer.from(line.split(" ")[2]!, "base64").toString(); sock.write("235 ok\r\n"); }
        else if (verb === "MAIL") { mail.from = line; sock.write("250 ok\r\n"); }
        else if (verb === "RCPT") { mail.to = line; sock.write("250 ok\r\n"); }
        else if (verb === "DATA") { inData = true; sock.write("354 go\r\n"); }
        else if (verb === "QUIT") { sock.write("221 bye\r\n"); sock.end(); }
      }
    });
  });
  return new Promise<{ mails: typeof mails; port: number; close: () => void }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ mails, port: (server.address() as { port: number }).port, close: () => server.close() })));
}

const until = async (what: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; !what(); ) {
    if (Date.now() > end) throw new Error(`timed out; the server said:\n${log}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

const smtp = await fakeSmtp();
const notes: { topic: string; title: string; message: string }[] = [];
const ntfy = Bun.serve({ port: 0, fetch: async (req) => (notes.push((await req.json()) as never), new Response("ok")) });
/** PowerDNS's HTTP API, keeping the zones it is given. */
const zones = new Map<string, { name: string; rrsets: { name: string; type: string; records: { content: string }[] }[] }>();
const pdnsKeys: string[] = [];
const pdns = Bun.serve({
  port: 0,
  fetch: async (req) => {
    pdnsKeys.push(req.headers.get("x-api-key") ?? "");
    const url = new URL(req.url);
    const name = decodeURIComponent(url.pathname.split("/zones/")[1] ?? "");
    if (req.method === "GET") return zones.has(name) ? Response.json(zones.get(name)) : new Response("not found", { status: 404 });
    const body = (await req.json()) as { name: string; nameservers: string[]; rrsets: { name: string; type: string; changetype?: string; records?: { content: string }[] }[] };
    if (req.method === "POST") {
      zones.set(body.name, { name: body.name, rrsets: [{ name: body.name, type: "SOA", records: [] }, { name: body.name, type: "NS", records: body.nameservers.map((content) => ({ content })) }, ...body.rrsets.map((r) => ({ name: r.name, type: r.type, records: r.records ?? [] }))] });
      return Response.json(zones.get(body.name), { status: 201 });
    }
    const zone = zones.get(name)!;
    for (const change of body.rrsets) {
      zone.rrsets = zone.rrsets.filter((r) => !(r.name === change.name && r.type === change.type));
      if (change.changetype === "REPLACE") zone.rrsets.push({ name: change.name, type: change.type, records: change.records ?? [] });
    }
    return new Response(null, { status: 204 });
  },
});
/** VictoriaMetrics and Grafana of the machine: they answer with what reached them. */
const upstream: { path: string; auth: string | null; user: string | null; tenant?: string | null }[] = [];
/** What the alert rule of this test finds, changed by the test. */
const testRule = { name: "volume", title: "volumen por encima del 85 %", labels: ["persistentvolumeclaim"], unit: " %", query: "stardust_test_rule" };
let ruleSeries: { metric: Record<string, string>; value: [number, string] }[] = [];
/** A rule of the logs, which VictoriaLogs answers at its stats path. */
const logRule = { name: "log-errors", title: "app con más de 100 líneas de error por minuto", labels: ["app"], unit: " líneas", query: "stardust_test_logs", minutes: 1, source: "logs" };
let logSeries: { metric: Record<string, string>; value: [number, string] }[] = [];
const local = Bun.serve({
  port: 0,
  fetch: (req) => {
    const url = new URL(req.url);
    if (url.searchParams.get("query") === testRule.query) return Response.json({ status: "success", data: { result: ruleSeries } });
    if (url.searchParams.get("query") === logRule.query) {
      return url.pathname === "/select/logsql/stats_query" ? Response.json({ status: "success", data: { result: logSeries } }) : new Response("wrong path", { status: 400 });
    }
    upstream.push({ path: url.pathname + url.search, auth: req.headers.get("authorization"), user: req.headers.get("x-stardust-user"), tenant: req.headers.get("accountid") });
    return new Response("ok", { headers: { "set-cookie": "grafana_session=x" } });
  },
});
const dir = tempDir("witness-server-");
writeFileSync(path.join(dir, "alerts.json"), JSON.stringify([testRule, logRule]));
writeFileSync(path.join(dir, "server.js"), serverSource());
const port = 20_000 + Math.floor(Math.random() * 20_000);
const child = Bun.spawn([process.execPath, path.join(dir, "server.js")], {
  env: {
    ...process.env,
    PORT: String(port), TICK_MS: "100", STATE_DIRECTORY: dir,
    TLS_CERT: path.join(fixtures, "test-tls.crt"), TLS_KEY: path.join(fixtures, "test-tls.key"),
    NODE_EXTRA_CA_CERTS: path.join(fixtures, "test-tls.crt"),
    PING_KEY: KEY, FROM: "stardust@alertas.example.com", TO: "ops@example.com",
    SMTP_URL: `smtps://user%40x:p%3Ass@127.0.0.1:${smtp.port}`,
    NTFY_URL: `http://127.0.0.1:${ntfy.port}/stardust-alerts`,
    PDNS_URL: `http://127.0.0.1:${pdns.port}`, PDNS_API_KEY: "pdns-key", ADMIN_KEY: adminKey("pw"),
    INGEST_KEY: telemetryKeys("pw").ingest, VIEW_KEY: telemetryKeys("pw").view,
    VM_URL: `http://127.0.0.1:${local.port}`, GRAFANA_URL: `http://127.0.0.1:${local.port}`, VL_URL: `http://127.0.0.1:${local.port}`, LOGS: "1",
    TELEMETRY_DATA: dir, ALERTS_FILE: path.join(dir, "alerts.json"),
  },
  stdout: "pipe", stderr: "pipe",
});
let log = "";
for (const stream of [child.stdout, child.stderr]) void (async () => { for await (const chunk of stream) log += new TextDecoder().decode(chunk); })();
after(() => { child.kill(); smtp.close(); ntfy.stop(true); pdns.stop(true); local.stop(true); });

const base = `https://127.0.0.1:${port}`;
const call = (method: string, p: string, body?: unknown, auth = KEY) =>
  fetch(`${base}${p}`, { method, headers: { authorization: `Bearer ${auth}` }, body: body === undefined ? undefined : JSON.stringify(body), tls: { ca: cert } });

test("witness server: answers over TLS, and only with the key", async () => {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/health`, { tls: { ca: cert } })).ok) break; } catch (err) { if (i > 100) throw err; }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal((await call("GET", "/status", undefined, "wrong")).status, 403);
  assert.equal((await call("GET", "/status")).status, 200);
});

/**
 * The emails and notices about cluster 'a' alone. The server also watches the disk of TELEMETRY_DATA, a folder of this
 * computer: where that disk is over 90 % full, it sends its own alert too (seen on 2026-12-12, at 93 %).
 */
const subjectOf = (data: string) => Buffer.from(/Subject: =\?utf-8\?B\?([^?]+)/.exec(data)?.[1] ?? "", "base64").toString();
const mailsOfA = () => smtp.mails.filter((m) => subjectOf(m.data).startsWith("[stardust] a:"));
const notesOfA = () => notes.filter((n) => n.title.startsWith("[stardust] a:"));

test("witness server: a cluster out of sync sends one email and one ntfy, and another when it is over", async () => {
  assert.equal((await call("POST", "/ping/a", { ok: false, detail: "PostgreSQL shop: la réplica b no está en sincronía" })).status, 200);
  await until(() => mailsOfA().length >= 1 && notesOfA().length >= 1);
  const [mail] = mailsOfA();
  assert.equal(mail!.auth, "\0user@x\0p:ss");
  assert.equal(mail!.to, "RCPT TO:<ops@example.com>");
  assert.match(mail!.data, /Subject: =\?utf-8\?B\?/);
  const body = Buffer.from(mail!.data.split("\n\n")[1]!.replaceAll("\n", ""), "base64").toString();
  assert.match(body, /la réplica b no está en sincronía/);
  assert.deepEqual([notesOfA()[0]!.topic, notesOfA()[0]!.title], ["stardust-alerts", "[stardust] a: sin sincronía"]);

  // The same problem again: no second email.
  await call("POST", "/ping/a", { ok: false, detail: "otra vez" });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(mailsOfA().length, 1);

  await call("POST", "/ping/a", { ok: true, detail: "" });
  await until(() => notesOfA().length >= 2);
  assert.equal(notesOfA()[1]!.title, "[stardust] a: resuelto");
  // The server marks it resolved once every channel is done, the email too: ntfy can arrive first.
  const alerted = async () => ((await (await call("GET", "/status")).json()) as { checks: { name: string; alerted: number }[] }).checks.map((c) => [c.name, c.alerted]);
  for (let end = Date.now() + 3000; JSON.stringify(await alerted()) !== '[["a",0]]' && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await alerted(), [["a", 0]]);
});

test("witness server: forgets a cluster, and sends a test alert", async () => {
  assert.equal((await call("DELETE", "/checks/a")).status, 200);
  const status = (await (await call("GET", "/status")).json()) as { checks: unknown[] };
  assert.equal(status.checks.length, 0);
  const res = await call("POST", "/test-alert");
  assert.equal(await res.text(), "sent");
});

test("witness monitor: finds the server, trusts only its certificate, and refuses another key", async () => {
  const { witnessMonitor } = await import("../src/monitor/witness.js");
  const w = { name: "t", provider: "vultr", region: "ewr" } as const;
  const monitor = witnessMonitor(w, "t.yaml", fetch, async () => ({ url: base, ca: cert }));
  assert.deepEqual(await monitor.deploy("pw"), { url: base, ca: cert });
  await assert.rejects(monitor.deploy("another"), /another STARDUST_BACKUP_PASSWORD/);
  const stranger = witnessMonitor(w, "t.yaml", fetch, async () => ({ url: base }));
  await assert.rejects(stranger.deploy("pw"), /does not answer/);
});

test("witness server: keeps its PowerDNS zone as stardust sends it, and only with the admin key", async () => {
  const zone = { zone: "apps.example.com", nameservers: ["ns-t1.example.com"], records: [{ name: "shop.apps.example.com", ttl: 30, failover: { path: "/up", groups: [["192.0.2.1"], ["192.0.2.2"]] } }] };
  assert.equal((await call("PUT", "/dns", zone)).status, 403, "the clusters' key cannot change it");
  assert.equal((await call("PUT", "/dns", zone, adminKey("pw"))).status, 200);
  const created = zones.get("apps.example.com.")!;
  assert.deepEqual(created.rrsets.map((r) => r.type), ["SOA", "NS", "LUA"]);
  assert.ok(created.rrsets[2]!.records[0]!.content.includes("ifurlup('https://shop.apps.example.com/up'"));
  assert.ok(pdnsKeys.every((k) => k === "pdns-key"));

  const switched = { ...zone, records: [{ name: "shop.apps.example.com", ttl: 30, a: ["192.0.2.2"] }] };
  assert.equal((await call("PUT", "/dns", switched, adminKey("pw"))).status, 200);
  assert.deepEqual(zones.get("apps.example.com.")!.rrsets.filter((r) => r.name === "shop.apps.example.com.").map((r) => [r.type, r.records[0]!.content]), [["A", "192.0.2.2"]]);

  const bad = { ...zone, records: [{ name: "shop.apps.example.com", ttl: 30, failover: { path: "/up')--", groups: [["192.0.2.1"]] } }] };
  assert.equal((await call("PUT", "/dns", bad, adminKey("pw"))).status, 400);
});

test("witness server: a witness that missed a zone takes the newer one from another witness", async () => {
  const newer = { zone: "apps.example.com", nameservers: ["ns-t1.example.com"], serial: 5_000, records: [{ name: "shop.apps.example.com", ttl: 30, a: ["192.0.2.9"] }] };
  const asked: string[] = [];
  const peer = Bun.serve({
    port: 0, hostname: "127.0.0.1", tls: { cert, key },
    fetch: (req) => (asked.push(req.headers.get("authorization") ?? ""), Response.json(newer)),
  });
  try {
    const peers = [{ url: `https://127.0.0.1:${peer.port}`, ca: cert }];
    const old = { zone: "apps.example.com", nameservers: ["ns-t1.example.com"], serial: 4_000, peers, records: [{ name: "shop.apps.example.com", ttl: 30, failover: { path: "/up", groups: [["192.0.2.1"], ["192.0.2.2"]] } }] };
    assert.equal((await call("PUT", "/dns", old, adminKey("pw"))).status, 200);
    const shop = () => zones.get("apps.example.com.")!.rrsets.filter((r) => r.name === "shop.apps.example.com.").map((r) => [r.type, r.records[0]!.content]);
    await until(() => JSON.stringify(shop()) === JSON.stringify([["A", "192.0.2.9"]]));
    assert.equal(asked[0], `Bearer ${adminKey("pw")}`);

    // What it holds now, to the admin key only; an older zone from a peer is not taken.
    assert.equal((await call("GET", "/dns")).status, 403);
    const held = (await (await call("GET", "/dns", undefined, adminKey("pw"))).json()) as { serial: number };
    assert.equal(held.serial, 5_000);
    newer.serial = 4_500;
    newer.records = [{ name: "shop.apps.example.com", ttl: 30, a: ["192.0.2.7"] }];
    const before = asked.length;
    await until(() => asked.length > before + 1);
    assert.deepEqual(shop(), [["A", "192.0.2.9"]]);
  } finally {
    peer.stop(true);
  }
});

test("witness server: the clusters only write metrics, and only the key that reads opens queries and Grafana", async () => {
  const { ingest, view } = telemetryKeys("pw");
  assert.equal((await call("POST", "/api/v1/write", "x", view)).status, 403);
  assert.equal((await call("GET", "/api/v1/write", undefined, ingest)).status, 405);
  assert.equal((await call("POST", "/api/v1/write", "x", ingest)).status, 200);
  assert.equal((await call("GET", "/api/v1/query?query=up", undefined, ingest)).status, 403);
  assert.equal((await call("GET", "/api/v1/query?query=up", undefined, KEY)).status, 403);
  assert.equal((await call("GET", "/api/v1/query?query=up", undefined, view)).status, 200);
  // The admin API of VictoriaMetrics is not passed on, whatever the key.
  assert.equal((await call("POST", "/api/v1/admin/tsdb/delete_series", undefined, view)).status, 403);
  const grafana = await call("GET", "/grafana/d/stardust", undefined, view);
  assert.equal(grafana.status, 200);
  assert.equal(grafana.headers.get("set-cookie"), null);
  assert.deepEqual(upstream.map((u) => [u.path, u.auth, u.user]), [
    ["/api/v1/write", null, null],
    ["/api/v1/query?query=up", null, null],
    ["/grafana/d/stardust", null, "admin"],
  ]);
});

test("witness server: an alert of the metrics after two minutes, and another when it is over", async () => {
  const before = notes.length;
  ruleSeries = [{ metric: { cluster: "shop", persistentvolumeclaim: "data-cola-0" }, value: [1, "93.4"] }];
  await until(() => notes.slice(before).some((n) => n.title === "[stardust] shop: volumen por encima del 85 %"));
  assert.match(notes.find((n) => n.title === "[stardust] shop: volumen por encima del 85 %")!.message, /data-cola-0: 93 %/);
  ruleSeries = [];
  await until(() => notes.some((n) => n.title === "[stardust] shop: volumen por encima del 85 % (resuelto)"));
  assert.equal(notes.filter((n) => n.title === "[stardust] shop: volumen por encima del 85 %").length, 1, "told once");
});

test("witness server: the clusters only write logs, and only the key that reads queries them", async () => {
  const { ingest, view } = telemetryKeys("pw");
  const from = upstream.length;
  assert.equal((await call("POST", "/insert/jsonline?_stream_fields=cluster", "x", view)).status, 403);
  assert.equal((await call("GET", "/insert/jsonline", undefined, ingest)).status, 405);
  const write = await fetch(`${base}/insert/jsonline?_stream_fields=cluster`, { method: "POST", headers: { authorization: `Bearer ${ingest}`, AccountID: "7" }, body: "{}", tls: { ca: cert } });
  assert.equal(write.status, 200);
  assert.equal((await call("GET", "/select/logsql/query?query=*", undefined, ingest)).status, 403);
  assert.equal((await call("GET", "/select/logsql/query?query=*", undefined, view)).status, 200);
  // Nothing else of VictoriaLogs: its other inserts, its admin paths.
  assert.equal((await call("POST", "/insert/elasticsearch/_bulk", "x", ingest)).status, 403);
  assert.equal((await call("GET", "/select/logsql/tail?query=*", undefined, view)).status, 403);
  assert.deepEqual(upstream.slice(from).map((u) => [u.path, u.auth, u.tenant]), [
    ["/insert/jsonline?_stream_fields=cluster", null, null],
    ["/select/logsql/query?query=*", null, null],
  ]);
});

test("witness server: an alert of the logs, asked of VictoriaLogs", async () => {
  const before = notes.length;
  logSeries = [{ metric: { __name__: "errors", cluster: "shop", app: "web" }, value: [1, "340"] }];
  const title = "[stardust] shop: app con más de 100 líneas de error por minuto";
  await until(() => notes.slice(before).some((n) => n.title === title));
  assert.match(notes.find((n) => n.title === title)!.message, /web: 340 líneas/);
  logSeries = [];
  await until(() => notes.some((n) => n.title === `${title} (resuelto)`));
});

test("witness server: the key that reads also sees how full the volume of the metrics is", async () => {
  const { ingest, view } = telemetryKeys("pw");
  assert.equal((await call("GET", "/telemetry/disk", undefined, ingest)).status, 403);
  const res = await call("GET", "/telemetry/disk", undefined, view);
  assert.equal(res.status, 200);
  const d = (await res.json()) as { usedPercent: number; freeBytes: number; sizeBytes: number };
  assert.ok(d.usedPercent >= 0 && d.usedPercent <= 100 && d.freeBytes > 0 && d.sizeBytes >= d.freeBytes, JSON.stringify(d));
});
