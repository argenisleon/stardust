import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECK_SCRIPT, checkManifests, installCheck, MONITOR, pingKey, removeCheck } from "../src/monitor/check.js";
import { cloudflareMonitor, deployMonitor, monitorConfig, workerSource } from "../src/monitor/cloudflare.js";
import { type Check, decide } from "../src/monitor/decide.js";
import { monitorFor } from "../src/monitor/index.js";
import { parseSpec } from "../src/spec.js";

const spec = parseSpec(`name: here\nprovider: digitalocean\nregion: tor1\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 2 }]\nproviders: { digitalocean: { sshKeys: ["1"] } }`);
const env = {
  STARDUST_CLOUDFLARE_TOKEN: "t0ken",
  STARDUST_CLOUDFLARE_ACCOUNT: "0123456789abcdef0123456789abcdef",
  STARDUST_MONITOR_FROM: "stardust@alertas.example.com",
  STARDUST_MONITOR_TO: "ops@example.com",
};
const config = monitorConfig(env);
const minute = 60_000;
const check = (c: Partial<Check>): Check => ({ name: "a", last_seen: 0, ok: 1, detail: "", alerted: 0, ...c });

test("decide: one email when a cluster falls out of sync, one when it is over", () => {
  const now = 10 * minute;
  assert.deepEqual(decide([check({ last_seen: now })], now, MONITOR.staleMs), []);
  const [down] = decide([check({ last_seen: now, ok: 0, detail: "PostgreSQL shop: la réplica b no está en sincronía (async)" })], now, MONITOR.staleMs);
  assert.equal(down!.kind, "down");
  assert.match(down!.subject, /a: sin sincronía/);
  assert.match(down!.text, /no está en sincronía/);
  // Already told: nothing more while it lasts.
  assert.deepEqual(decide([check({ last_seen: now, ok: 0, alerted: 1 })], now, MONITOR.staleMs), []);
  const [up] = decide([check({ last_seen: now, ok: 1, alerted: 1 })], now, MONITOR.staleMs);
  assert.equal(up!.kind, "up");
});

test("decide: a cluster that stops reporting is taken as lost", () => {
  const now = 100 * minute;
  assert.deepEqual(decide([check({ last_seen: now - 2 * minute })], now, MONITOR.staleMs), []);
  const [down] = decide([check({ last_seen: now - 5 * minute })], now, MONITOR.staleMs);
  assert.equal(down!.kind, "down");
  assert.match(down!.subject, /no responde/);
  assert.match(down!.text, /hace 5 minutos/);
  // A silent cluster that was already reported is not "resolved" because it was fine before.
  assert.deepEqual(decide([check({ last_seen: now - 5 * minute, alerted: 1 })], now, MONITOR.staleMs), []);
});

/** The Worker as Cloudflare runs it, with D1 and the email binding faked. */
async function worker() {
  const rows = new Map<string, Check>();
  const sent: { from: string; to: string; raw: string }[] = [];
  const DB = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind: (...a: unknown[]) => ((args = a), stmt),
        async all() { return { results: [...rows.values()].map((r) => ({ ...r })) }; },
        async run() {
          if (sql.startsWith("INSERT")) {
            const [name, last_seen, ok, detail] = args as [string, number, number, string];
            rows.set(name, { ...(rows.get(name) ?? { alerted: 0 }), name, last_seen, ok, detail } as Check);
          } else if (sql.startsWith("UPDATE")) rows.get(args[1] as string)!.alerted = args[0] as number;
          else if (sql.startsWith("DELETE")) rows.delete(args[0] as string);
          else throw new Error(`unexpected ${sql}`);
        },
      };
      return stmt;
    },
  };
  (globalThis as Record<string, unknown>).__EmailMessage = class { constructor(public from: string, public to: string, public raw: string) {} };
  const source = workerSource().replace('import { EmailMessage } from "cloudflare:email";', "const EmailMessage = globalThis.__EmailMessage;");
  const mod = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
  const workerEnv = { DB, ALERT: { send: async (m: { from: string; to: string; raw: string }) => void sent.push(m) }, PING_KEY: "k", FROM: env.STARDUST_MONITOR_FROM, TO: env.STARDUST_MONITOR_TO };
  const call = (method: string, path: string, body?: unknown, key = "k") =>
    mod.fetch(new Request(`https://m.example.workers.dev${path}`, { method, headers: { authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) }), workerEnv) as Promise<Response>;
  return { rows, sent, call, tick: () => mod.scheduled({}, workerEnv) as Promise<void> };
}

test("worker: keeps the reports, emails once per incident and once when it is over", async () => {
  const w = await worker();
  assert.equal((await w.call("POST", "/ping/here", { ok: true }, "wrong")).status, 403);
  assert.equal((await w.call("POST", "/ping/Bad_Name", { ok: true })).status, 404);
  assert.equal((await w.call("POST", "/ping/here", { ok: false, detail: "MySQL tienda: ninguna réplica conectada" })).status, 200);
  await w.tick();
  await w.tick();
  assert.equal(w.sent.length, 1);
  const raw = w.sent[0]!.raw;
  assert.equal(w.sent[0]!.to, env.STARDUST_MONITOR_TO);
  assert.match(raw, /^From: stardust <stardust@alertas\.example\.com>\r\n/);
  const subject = /Subject: =\?utf-8\?B\?([^?]+)\?=/.exec(raw)![1]!;
  assert.equal(Buffer.from(subject, "base64").toString("utf8"), "[stardust] here: sin sincronía");
  assert.match(raw, /ninguna réplica conectada/);

  await w.call("POST", "/ping/here", { ok: true });
  await w.tick();
  assert.equal(w.sent.length, 2);
  assert.equal(w.rows.get("here")!.alerted, 0);

  const status = await (await w.call("GET", "/status")).json() as { checks: Check[] };
  assert.equal(status.checks[0]!.name, "here");
  await w.call("DELETE", "/checks/here");
  assert.equal(w.rows.size, 0);
});

test("monitorConfig: says what is missing, and checks the account and addresses", () => {
  assert.throws(() => monitorConfig({}), /STARDUST_CLOUDFLARE_TOKEN, STARDUST_CLOUDFLARE_ACCOUNT, STARDUST_MONITOR_FROM, STARDUST_MONITOR_TO/);
  assert.throws(() => monitorConfig({ ...env, STARDUST_CLOUDFLARE_ACCOUNT: "nope" }), /32-character/);
  assert.throws(() => monitorConfig({ ...env, STARDUST_MONITOR_TO: "nobody" }), /STARDUST_MONITOR_TO is an email/);
});

test("pingKey: the same for every cluster with the same backup password, and not the password", () => {
  assert.equal(pingKey("secret"), pingKey("secret"));
  assert.notEqual(pingKey("secret"), pingKey("other"));
  assert.doesNotMatch(pingKey("secret"), /secret/);
});

/** Cloudflare's API, answering as it does. */
function cloudflare(opts: { verified?: boolean; database?: boolean } = {}) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const request = (async (url: string, init: RequestInit) => {
    const path = url.replace(`https://api.cloudflare.com/client/v4/accounts/${env.STARDUST_CLOUDFLARE_ACCOUNT}`, "");
    calls.push({ method: init.method!, path, body: init.body });
    const auth = (init.headers as Record<string, string>).authorization;
    // The Worker itself takes the clusters' key; Cloudflare's API, the token.
    assert.equal(auth, path.startsWith("https://") ? `Bearer ${pingKey("pw")}` : "Bearer t0ken");
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }));
    if (path === "/email/routing/addresses") return ok([{ email: "OPS@example.com", verified: opts.verified === false ? null : "2026-12-04T00:00:00Z" }]);
    if (path.startsWith("/d1/database?")) return ok(opts.database ? [{ uuid: "db-old", name: "stardust-monitor" }] : []);
    if (path === "/d1/database") return ok({ uuid: "db-new" });
    if (path === "/workers/subdomain") return ok({ subdomain: "acme" });
    if (path.startsWith("https://")) return new Response("ok");
    return ok({});
  }) as unknown as typeof fetch;
  return { calls, request };
}

test("deployMonitor: refuses an address that is not verified, before changing anything", async () => {
  const cf = cloudflare({ verified: false });
  await assert.rejects(deployMonitor(config, "pw", cf.request), /not verified yet/);
  assert.deepEqual(cf.calls.map((c) => c.method), ["GET"]);
});

test("deployMonitor: creates the database once, uploads the Worker with its bindings and schedule", async () => {
  const cf = cloudflare();
  const deployed = await deployMonitor(config, "pw", cf.request);
  assert.deepEqual(deployed, { url: "https://stardust-monitor.acme.workers.dev", database: "db-new" });
  assert.ok(cf.calls.some((c) => c.method === "POST" && c.path === "/d1/database"));
  const upload = cf.calls.find((c) => c.method === "PUT" && c.path === "/workers/scripts/stardust-monitor")!;
  const meta = JSON.parse(await ((upload.body as FormData).get("metadata") as Blob).text());
  assert.deepEqual(meta.bindings.map((b: { type: string }) => b.type), ["d1", "send_email", "secret_text", "plain_text", "plain_text"]);
  assert.equal(meta.bindings[2].text, pingKey("pw"));
  assert.equal(meta.bindings[1].destination_address, env.STARDUST_MONITOR_TO);
  assert.deepEqual(JSON.parse(cf.calls.find((c) => c.path.endsWith("/schedules"))!.body as string), [{ cron: "* * * * *" }]);

  const again = cloudflare({ database: true });
  assert.equal((await deployMonitor(config, "pw", again.request)).database, "db-old");
  assert.ok(!again.calls.some((c) => c.method === "POST" && c.path === "/d1/database"));
});

test("checkManifests: a job every minute, with only the permissions it needs, from a pinned image", () => {
  const items = checkManifests("here", { url: "https://m.example.workers.dev" }, "k");
  const role = items.find((i) => i.kind === "Role") as { rules: { resources: string[]; verbs: string[] }[] };
  assert.ok(role.rules.every((r) => !r.verbs.includes("*") && !r.resources.includes("*")));
  assert.ok(role.rules.every((r) => r.verbs.every((v) => ["get", "list", "create"].includes(v))));
  const job = JSON.stringify(items.find((i) => i.kind === "CronJob"));
  assert.match(job, /"schedule":"\* \* \* \* \*"/);
  assert.match(job, /alpine\/k8s:[\d.]+@sha256:[0-9a-f]{64}/);
  assert.match(job, /"runAsNonRoot":true/);
  const secret = items.find((i) => i.kind === "Secret") as { stringData: Record<string, string> };
  assert.deepEqual(secret.stringData, { url: "https://m.example.workers.dev", key: "k", cluster: "here" });
});

test("CHECK_SCRIPT: looks at both engines and reports to the monitor", () => {
  assert.match(CHECK_SCRIPT, /pg_stat_replication/);
  assert.match(CHECK_SCRIPT, /pg_stat_wal_receiver/);
  assert.match(CHECK_SCRIPT, /Rpl_semi_sync_source_clients/);
  assert.match(CHECK_SCRIPT, /replication_connection_status/);
  assert.match(CHECK_SCRIPT, /"\$URL\/ping\/\$CLUSTER"/);
  // The image has no openssl: the expiry comes from the secret, with the dot escaped for kubectl.
  assert.ok(CHECK_SCRIPT.includes("{.metadata.annotations.stardust\\.dev/expires}"));
  assert.doesNotMatch(CHECK_SCRIPT, /openssl/);
  // The heredocs end at the start of a line, or the shell never finds their end.
  assert.equal(CHECK_SCRIPT.match(/^EOF$/gm)?.length, 2);
});

test("installCheck: needs the databases, applies the job and runs it once now", async () => {
  const calls: string[][] = [];
  const empty = async (args: string[]) => (calls.push(args), "");
  await assert.rejects(installCheck(spec, { password: "pw" } as never, { url: "https://m.example.workers.dev" }, empty), /no databases yet/);
  calls.length = 0;
  let applied = "";
  const run = async (args: string[], stdin?: string) => {
    calls.push(args);
    if (args[0] === "apply") applied = stdin!;
    return args[0] === "get" ? "namespace/databases\n" : "";
  };
  assert.match(await installCheck(spec, { password: "pw" } as never, { url: "https://m.example.workers.dev" }, run), /every minute/);
  assert.ok(applied.includes(pingKey("pw")));
  assert.deepEqual(calls.at(-1)!.slice(0, 2), ["create", "job"]);
});

test("removeCheck: deletes the job when reachable and forgets the cluster", async () => {
  const cf = cloudflare();
  const calls: string[][] = [];
  const endpoint = await cloudflareMonitor(config, cf.request).endpoint();
  assert.match(await removeCheck(spec, endpoint, "pw", async (a) => (calls.push(a), ""), cf.request), /no longer watches/);
  assert.equal(calls[0]![0], "delete");
  assert.ok(cf.calls.some((c) => c.method === "DELETE" && c.path === "https://stardust-monitor.acme.workers.dev/checks/here"));
});

test("monitorFor: the Cloudflare monitor, with its settings from the environment", async () => {
  const cf = cloudflare();
  const monitor = await monitorFor("cloudflare", { env, request: cf.request });
  assert.match(monitor.plan().join(" "), /Worker 'stardust-monitor'.*0123456789abcdef0123456789abcdef/);
  assert.deepEqual(await monitor.deploy("pw"), { url: "https://stardust-monitor.acme.workers.dev" });
  await assert.rejects(monitorFor("cloudflare", { env: {} }), /STARDUST_CLOUDFLARE_TOKEN/);
});
