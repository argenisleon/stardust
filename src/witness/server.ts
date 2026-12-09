import { MONITOR } from "../monitor/check.js";
import { decide } from "../monitor/decide.js";
import { alertRound } from "./alerts.js";
import { zoneChanges } from "./dns.js";

/**
 * The monitor as it runs on the witness: one file for Bun, with no packages.
 * It answers the clusters as the Cloudflare Worker does (monitor/check.ts),
 * keeps their reports in SQLite, and every minute applies the same rules
 * (decide, copied here) to send the alerts by email over SMTP, by ntfy, or both.
 *
 * Settings come from the environment, which the witness's systemd unit fills:
 * PING_KEY, FROM and TO with SMTP_URL (smtps://user:password@host:465), NTFY_URL
 * (https://ntfy.sh/<topic>), PORT (443). The certificate and its key are read
 * from TLS_CERT and TLS_KEY, or from systemd's credentials directory.
 *
 * With telemetry (telemetry.ts), INGEST_KEY lets the clusters write metrics
 * to VictoriaMetrics, and VIEW_KEY reads them and opens Grafana: both listen
 * on the machine alone, at VM_URL and GRAFANA_URL. With LOGS, the same keys
 * write and read the logs of VictoriaLogs, at VL_URL.
 */
/** Above this share of the volume of the metrics in use, the witness warns; below DISK_CLEAR, it says it is over. */
export const DISK_ALERT = 90;
const DISK_CLEAR = 85;

/**
 * Whether the volume of the metrics changes from having room to being nearly
 * full, or back: the alert to send then, or null. Copied into the server, so
 * it stays self-contained. VictoriaMetrics stops storing (read-only) when it
 * fills, and Grafana then shows nothing new without saying why.
 */
export function diskAlert(full: boolean, usedPercent: number, alertAt: number, clearAt: number): { full: boolean; subject: string; text: string } | null {
  if (!full && usedPercent >= alertAt) {
    return {
      full: true,
      subject: "[stardust] el volumen de las métricas está al " + usedPercent + " %",
      text: "El testigo tiene el volumen de la telemetría al " + usedPercent + " %. Cuando se llena, VictoriaMetrics deja de guardar métricas y los clústeres las guardan en su disco hasta 520 MiB cada uno. Haz el volumen más grande (disk en el spec del testigo) o guarda menos días (retention), y aplica el testigo.",
    };
  }
  if (full && usedPercent < clearAt) return { full: false, subject: "[stardust] el volumen de las métricas tiene espacio otra vez", text: "El volumen de la telemetría está al " + usedPercent + " %." };
  return null;
}

export function serverSource(): string {
  return `import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import os from "node:os";
import net from "node:net";
import tls from "node:tls";
const STALE_MS = ${MONITOR.staleMs};
${decide.toString()}
${zoneChanges.toString()}
${diskAlert.toString()}
${alertRound.toString()}
const env = process.env;
const creds = env.CREDENTIALS_DIRECTORY;
const cert = readFileSync(env.TLS_CERT ?? creds + "/tls.crt", "utf8");
const key = readFileSync(env.TLS_KEY ?? creds + "/tls.key", "utf8");
const db = new Database((env.STATE_DIRECTORY ?? ".") + "/checks.db");
db.run("CREATE TABLE IF NOT EXISTS checks (name TEXT PRIMARY KEY, last_seen INTEGER NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL DEFAULT '', alerted INTEGER NOT NULL DEFAULT 0)");

const encodeHeader = (s) => "=?utf-8?B?" + Buffer.from(s).toString("base64") + "?=";
function message(subject, text) {
  const domain = env.FROM.split("@")[1];
  const body = Buffer.from(text).toString("base64").replace(/.{1,76}/g, "$&\\r\\n");
  return [
    "From: stardust <" + env.FROM + ">", "To: " + env.TO, "Subject: " + encodeHeader(subject),
    "Message-ID: <" + crypto.randomUUID() + "@" + domain + ">", "Date: " + new Date().toUTCString(),
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", body,
  ].join("\\r\\n");
}

/** One reply at a time from an SMTP server: the lines up to the one with a space after its code. */
function replies(sock) {
  let buf = "", error = null;
  const ready = [], waiting = [];
  const flush = () => {
    for (let m; (m = /(?:^|\\n)(\\d{3}) [^\\n]*\\n/.exec(buf)); ) {
      const end = m.index + m[0].length;
      ready.push({ code: m[1], text: buf.slice(0, end).trim() });
      buf = buf.slice(end);
    }
    while (waiting.length && (ready.length || error)) {
      const w = waiting.shift();
      if (ready.length) w.resolve(ready.shift());
      else w.reject(error);
    }
  };
  sock.on("data", (d) => { buf += d; flush(); });
  sock.on("error", (e) => { error = e; flush(); });
  sock.on("close", () => { error ??= new Error("the SMTP server closed the connection"); flush(); });
  return async (line, want) => {
    if (line !== null) sock.write(line + "\\r\\n");
    const r = await new Promise((resolve, reject) => { waiting.push({ resolve, reject }); flush(); });
    if (r.code[0] !== want) throw new Error("SMTP " + (line === null ? "greeting" : line.split(" ")[0]) + ": " + r.text);
    return r;
  };
}

async function smtp(subject, text) {
  const u = new URL(env.SMTP_URL);
  // A name is sent for the server to pick its certificate; an IP address is not allowed there.
  const sock = tls.connect({ host: u.hostname, port: Number(u.port || 465), ...(net.isIP(u.hostname) ? {} : { servername: u.hostname }) });
  sock.setEncoding("utf8");
  sock.setTimeout(30000, () => sock.destroy(new Error("the SMTP server did not answer in 30 s")));
  const say = replies(sock);
  try {
    await say(null, "2");
    await say("EHLO stardust-witness", "2");
    await say("AUTH PLAIN " + Buffer.from("\\0" + decodeURIComponent(u.username) + "\\0" + decodeURIComponent(u.password)).toString("base64"), "2");
    await say("MAIL FROM:<" + env.FROM + ">", "2");
    await say("RCPT TO:<" + env.TO + ">", "2");
    await say("DATA", "3");
    await say(message(subject, text).replace(/^\\./gm, "..") + "\\r\\n.", "2");
    await say("QUIT", "2").catch(() => {});
  } finally {
    sock.end();
  }
}

async function ntfy(subject, text) {
  const u = new URL(env.NTFY_URL);
  const res = await fetch(u.origin + "/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ topic: u.pathname.slice(1), title: subject, message: text, priority: 4 }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error("ntfy answered HTTP " + res.status);
}

/** Every channel set up; the alert counts as sent when at least one took it. */
async function alert(subject, text) {
  const channels = [...(env.SMTP_URL ? [smtp] : []), ...(env.NTFY_URL ? [ntfy] : [])];
  const results = await Promise.allSettled(channels.map((send) => send(subject, text)));
  for (const r of results) if (r.status === "rejected") console.error("alert not sent: " + r.reason?.message);
  return results.some((r) => r.status === "fulfilled");
}

/** The witness's own PowerDNS, through its HTTP API on this machine (compile.ts dnsSetup). */
async function pdns(method, path, body) {
  const res = await fetch((env.PDNS_URL ?? "http://127.0.0.1:8081") + "/api/v1/servers/localhost" + path, {
    method, headers: { "x-api-key": env.PDNS_API_KEY, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000),
  });
  if (method === "GET" && res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) throw new Error("PowerDNS answered " + res.status + ": " + text.slice(0, 300));
  return text ? JSON.parse(text) : {};
}

async function syncZone(z) {
  const current = await pdns("GET", "/zones/" + z.zone + ".");
  const change = zoneChanges(z, current ? current.rrsets.map((r) => ({ name: r.name, type: r.type })) : null);
  await pdns(change.method, change.path, change.body);
}

db.run("CREATE TABLE IF NOT EXISTS zone (id INTEGER PRIMARY KEY CHECK (id = 1), serial INTEGER NOT NULL, body TEXT NOT NULL)");
const isZone = (z) => !!z && typeof z.zone === "string" && Array.isArray(z.nameservers) && Array.isArray(z.records);
const storedZone = () => {
  const row = db.query("SELECT body FROM zone WHERE id = 1").get();
  return row ? JSON.parse(row.body) : null;
};
async function takeZone(z) {
  await syncZone(z);
  db.query("INSERT INTO zone (id, serial, body) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET serial = ?1, body = ?2").run(z.serial, JSON.stringify(z));
}

// A witness that was down when the zone changed (a failover) would answer the old
// one when it is back. So each asks the others, and takes a zone with a higher serial.
let catching = false;
async function catchUp() {
  const mine = storedZone();
  if (catching || !mine || !env.ADMIN_KEY || !env.PDNS_API_KEY) return;
  catching = true;
  try {
    for (const peer of Array.isArray(mine.peers) ? mine.peers : []) {
      try {
        const res = await fetch(peer.url + "/dns", { headers: { authorization: "Bearer " + env.ADMIN_KEY }, tls: { ca: peer.ca }, signal: AbortSignal.timeout(10000) });
        if (!res.ok) continue;
        const z = await res.json();
        const now = storedZone();
        if (isZone(z) && z.zone === now.zone && Number.isSafeInteger(z.serial) && z.serial > now.serial) {
          // Without a list of its own it would stop asking the others.
          await takeZone({ ...z, peers: Array.isArray(z.peers) ? z.peers : mine.peers });
          console.log("took zone " + z.serial + " from " + peer.url);
        }
      } catch (err) {
        console.error("could not ask " + peer.url + " for the zone: " + err.message);
      }
    }
  } finally {
    catching = false;
  }
}
catchUp();
setInterval(catchUp, Number(env.TICK_MS ?? 60000));

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    for (const a of decide(db.query("SELECT * FROM checks").all(), Date.now(), STALE_MS)) {
      // Not marked when nothing went out: it is tried again at the next tick.
      if (await alert(a.subject, a.text)) db.query("UPDATE checks SET alerted = ?1 WHERE name = ?2").run(a.kind === "down" ? 1 : 0, a.name);
    }
  } finally {
    ticking = false;
  }
}
setInterval(tick, Number(env.TICK_MS ?? 60000));

/** The volume of the metrics, as a user that is not root sees it: VictoriaMetrics is one. */
function telemetryDisk() {
  const s = statfsSync(env.TELEMETRY_DATA ?? "/var/lib/stardust-telemetry");
  const usable = s.blocks - (s.bfree - s.bavail);
  return { usedPercent: Math.round((100 * (usable - s.bavail)) / usable), freeBytes: s.bavail * s.bsize, sizeBytes: usable * s.bsize };
}
let diskFull = false;
async function checkDisk() {
  if (!env.INGEST_KEY) return;
  let d;
  try { d = telemetryDisk(); } catch { return; }
  const a = diskAlert(diskFull, d.usedPercent, ${DISK_ALERT}, ${DISK_CLEAR});
  // Not marked when nothing went out: it is tried again at the next tick.
  if (a && (await alert(a.subject, a.text))) diskFull = a.full;
}
setInterval(checkDisk, Number(env.TICK_MS ?? 60000));

// The alerts of the metrics (alerts.ts): their rules come in a file, and their state stays across restarts.
const ALERTS = env.ALERTS_FILE ?? "/etc/stardust-witness/alerts.json";
const rules = env.INGEST_KEY && existsSync(ALERTS) ? JSON.parse(readFileSync(ALERTS, "utf8")) : [];
db.run("CREATE TABLE IF NOT EXISTS metric_alerts (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)");
let alertRows = JSON.parse(db.query("SELECT body FROM metric_alerts WHERE id = 1").get()?.body ?? "[]");
const saveAlerts = () => db.query("INSERT INTO metric_alerts (id, body) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET body = ?1").run(JSON.stringify(alertRows));
async function firingOf(rule) {
  // A rule of the logs is a LogsQL stats query, which VictoriaLogs answers as VictoriaMetrics does.
  const url = rule.source === "logs" ? VL_URL + "/select/logsql/stats_query" : VM_URL + "/api/v1/query";
  const res = await fetch(url + "?query=" + encodeURIComponent(rule.query), { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error((rule.source === "logs" ? "VictoriaLogs" : "VictoriaMetrics") + " answered " + res.status + " to " + rule.name);
  const body = await res.json();
  return (body.data?.result ?? []).map((s) => {
    const { __name__, ...labels } = s.metric;
    return { rule: rule.name, labels, value: Number(s.value?.[1]) };
  });
}
let evaluating = false;
async function evaluate() {
  if (evaluating || !rules.length) return;
  evaluating = true;
  try {
    const firing = [];
    // A rule that cannot be asked keeps its rows as they are: no alert starts or ends on a failed query.
    const failed = new Set();
    for (const rule of rules) {
      try { firing.push(...(await firingOf(rule))); } catch (err) { failed.add(rule.name); console.error("could not evaluate " + rule.name + ": " + err.message); }
    }
    const kept = alertRows.filter((r) => failed.has(r.rule));
    const round = alertRound(alertRows.filter((r) => !failed.has(r.rule)), firing, rules);
    for (const m of round.messages) {
      if (!(await alert(m.subject, m.text))) continue;
      for (const r of round.rows) if (m.keys.includes(r.key)) r.told = m.kind === "start";
      if (m.kind === "over") round.rows = round.rows.filter((r) => !m.keys.includes(r.key));
    }
    alertRows = [...kept, ...round.rows.filter((r) => r.told || r.gone === 0)];
    saveAlerts();
  } finally {
    evaluating = false;
  }
}
setInterval(evaluate, Number(env.TICK_MS ?? 60000));

const authorized = (req) => req.headers.get("authorization") === "Bearer " + env.PING_KEY;
const VM_URL = env.VM_URL ?? "http://127.0.0.1:8428";
const GRAFANA_URL = env.GRAFANA_URL ?? "http://127.0.0.1:3000";
const VL_URL = env.VL_URL ?? "http://127.0.0.1:9428";
const keyed = (req, key) => !!key && req.headers.get("authorization") === "Bearer " + key;

/** Passes a request on to a service of this machine, without the key; Grafana's user is set here only. */
async function forward(req, url, base, user) {
  const headers = new Headers(req.headers);
  // AccountID and ProjectID would pick another tenant of VictoriaLogs.
  for (const h of ["authorization", "host", "x-stardust-user", "origin", "cookie", "accountid", "projectid"]) headers.delete(h);
  if (user) headers.set("x-stardust-user", user);
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
  try {
    const res = await fetch(base + url.pathname + url.search, { method: req.method, headers, body, redirect: "manual", decompress: false });
    const out = new Headers(res.headers);
    out.delete("set-cookie");
    return new Response(res.body, { status: res.status, headers: out });
  } catch (err) {
    return new Response("telemetry is not running: " + err.message, { status: 502 });
  }
}

/** The routes of the logs: the clusters write JSON lines, stardust reads with LogsQL. */
function logs(req, url) {
  if (!env.LOGS) return null;
  if (url.pathname === "/insert/jsonline") {
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    return keyed(req, env.INGEST_KEY) ? forward(req, url, VL_URL) : new Response("forbidden", { status: 403 });
  }
  if (!/^\\/select\\/logsql\\/(query|hits|stats_query|stats_query_range|field_names|field_values|streams)$/.test(url.pathname)) return null;
  return keyed(req, env.VIEW_KEY) ? forward(req, url, VL_URL) : new Response("forbidden", { status: 403 });
}

/** The routes of telemetry, or null for the others. */
function telemetry(req, url) {
  if (!env.INGEST_KEY) return null;
  const logged = logs(req, url);
  if (logged) return logged;
  if (url.pathname === "/api/v1/write") {
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    return keyed(req, env.INGEST_KEY) ? forward(req, url, VM_URL) : new Response("forbidden", { status: 403 });
  }
  if (url.pathname === "/telemetry/disk") {
    if (!keyed(req, env.VIEW_KEY)) return new Response("forbidden", { status: 403 });
    // The witness's own memory too: it keeps every cluster's metrics.
    const memoryUsedPercent = Math.round(100 * (1 - os.freemem() / os.totalmem()));
    try { return Response.json({ ...telemetryDisk(), memoryUsedPercent, load: os.loadavg()[0] }); } catch (err) { return new Response(err.message, { status: 500 }); }
  }
  const read = /^\\/api\\/v1\\/(query|query_range|series|labels|label\\/[^/]+\\/values|status\\/tsdb)$/.test(url.pathname);
  const grafana = url.pathname === "/grafana" || url.pathname.startsWith("/grafana/");
  if (!read && !grafana) return null;
  if (!keyed(req, env.VIEW_KEY)) return new Response("forbidden", { status: 403 });
  return grafana ? forward(req, url, GRAFANA_URL, "admin") : forward(req, url, VM_URL);
}
const server = Bun.serve({
  port: Number(env.PORT ?? 443),
  tls: { cert, key },
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") return new Response("ok");
    if (req.method === "PUT" && url.pathname === "/dns") {
      if (!env.ADMIN_KEY || !env.PDNS_API_KEY) return new Response("this witness answers no zone", { status: 409 });
      if (req.headers.get("authorization") !== "Bearer " + env.ADMIN_KEY) return new Response("forbidden", { status: 403 });
      const z = await req.json().catch(() => null);
      if (!isZone(z)) return new Response("bad request", { status: 400 });
      // From a stardust that sends none: newer than any before.
      if (!Number.isSafeInteger(z.serial)) z.serial = Date.now();
      try {
        await takeZone(z);
        return new Response("ok");
      } catch (err) {
        return new Response(err.message, { status: /^PowerDNS/.test(err.message) ? 502 : 400 });
      }
    }
    if (req.method === "GET" && url.pathname === "/dns") {
      if (!env.ADMIN_KEY || req.headers.get("authorization") !== "Bearer " + env.ADMIN_KEY) return new Response("forbidden", { status: 403 });
      const z = storedZone();
      return z ? Response.json(z) : new Response("no zone", { status: 404 });
    }
    const metrics = telemetry(req, url);
    if (metrics) return metrics;
    if (!authorized(req)) return new Response("forbidden", { status: 403 });
    if (req.method === "GET" && url.pathname === "/status") {
      return Response.json({ now: Date.now(), checks: db.query("SELECT * FROM checks ORDER BY name").all() });
    }
    const ping = url.pathname.match(/^\\/ping\\/([a-z0-9-]{1,63})$/);
    if (req.method === "POST" && ping) {
      const body = await req.json().catch(() => ({}));
      db.query("INSERT INTO checks (name, last_seen, ok, detail, alerted) VALUES (?1, ?2, ?3, ?4, 0) ON CONFLICT(name) DO UPDATE SET last_seen = ?2, ok = ?3, detail = ?4")
        .run(ping[1], Date.now(), body.ok === true ? 1 : 0, String(body.detail ?? "").slice(0, 1000));
      return new Response("ok");
    }
    const forget = url.pathname.match(/^\\/checks\\/([a-z0-9-]{1,63})$/);
    if (req.method === "DELETE" && forget) {
      db.query("DELETE FROM checks WHERE name = ?1").run(forget[1]);
      return new Response("ok");
    }
    if (req.method === "POST" && url.pathname === "/test-alert") {
      const sent = await alert("[stardust] prueba del testigo", "El testigo puede enviar avisos.");
      return new Response(sent ? "sent" : "not sent", { status: sent ? 200 : 502 });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log("stardust witness on port " + server.port);
`;
}
