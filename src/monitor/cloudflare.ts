import { cloudflare, type Request } from "../cloudflare.js";
import { SpecError } from "../spec.js";
import { MONITOR, pingKey } from "./check.js";
import { decide } from "./decide.js";
import type { Monitor } from "./index.js";

/**
 * The monitor as a Cloudflare Worker: it keeps the reports in D1, checks them
 * every minute and sends the email through Email Routing.
 *
 * Free on Cloudflare's plan: the Worker, its D1 database and the email to an
 * address verified in Email Routing.
 */

export const WORKER = {
  name: "stardust-monitor",
  database: "stardust-monitor",
  compatibilityDate: "2026-11-01",
};

/** The Worker: receives the reports, keeps them in D1, and checks them every minute. */
export function workerSource(): string {
  return `import { EmailMessage } from "cloudflare:email";
const STALE_MS = ${MONITOR.staleMs};
${decide.toString()}
const encodeHeader = (s) => "=?utf-8?B?" + btoa(String.fromCharCode(...new TextEncoder().encode(s))) + "?=";
async function mail(env, subject, text) {
  const domain = env.FROM.split("@")[1];
  const raw = [
    "From: stardust <" + env.FROM + ">", "To: " + env.TO, "Subject: " + encodeHeader(subject),
    "Message-ID: <" + crypto.randomUUID() + "@" + domain + ">", "Date: " + new Date().toUTCString(),
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit", "", text,
  ].join("\\r\\n");
  await env.ALERT.send(new EmailMessage(env.FROM, env.TO, raw));
}
const authorized = (req, env) => req.headers.get("authorization") === "Bearer " + env.PING_KEY;
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!authorized(req, env)) return new Response("forbidden", { status: 403 });
    if (req.method === "GET" && url.pathname === "/status") {
      const { results } = await env.DB.prepare("SELECT * FROM checks ORDER BY name").all();
      return Response.json({ now: Date.now(), checks: results });
    }
    const ping = url.pathname.match(/^\\/ping\\/([a-z0-9-]{1,63})$/);
    if (req.method === "POST" && ping) {
      const body = await req.json().catch(() => ({}));
      const ok = body.ok === true ? 1 : 0;
      const detail = String(body.detail ?? "").slice(0, 1000);
      await env.DB.prepare("INSERT INTO checks (name, last_seen, ok, detail, alerted) VALUES (?1, ?2, ?3, ?4, 0) ON CONFLICT(name) DO UPDATE SET last_seen = ?2, ok = ?3, detail = ?4")
        .bind(ping[1], Date.now(), ok, detail).run();
      return new Response("ok");
    }
    const forget = url.pathname.match(/^\\/checks\\/([a-z0-9-]{1,63})$/);
    if (req.method === "DELETE" && forget) {
      await env.DB.prepare("DELETE FROM checks WHERE name = ?1").bind(forget[1]).run();
      return new Response("ok");
    }
    return new Response("not found", { status: 404 });
  },
  async scheduled(event, env) {
    const { results } = await env.DB.prepare("SELECT * FROM checks").all();
    for (const a of decide(results, Date.now(), STALE_MS)) {
      await mail(env, a.subject, a.text);
      await env.DB.prepare("UPDATE checks SET alerted = ?1 WHERE name = ?2").bind(a.kind === "down" ? 1 : 0, a.name).run();
    }
  },
};
`;
}

export interface MonitorConfig {
  token: string;
  account: string;
  from: string;
  to: string;
}

const VARS = {
  token: "STARDUST_CLOUDFLARE_TOKEN",
  account: "STARDUST_CLOUDFLARE_ACCOUNT",
  from: "STARDUST_MONITOR_FROM",
  to: "STARDUST_MONITOR_TO",
} as const;

export function monitorConfig(env: Record<string, string | undefined> = process.env): MonitorConfig {
  const entries = Object.entries(VARS).map(([key, name]) => [key, name, env[name]?.trim() ?? ""] as const);
  const missing = entries.filter(([, , v]) => !v).map(([, name]) => name);
  if (missing.length) throw new SpecError(`The monitor needs ${missing.join(", ")}; see docs/monitor.md.`);
  const config = Object.fromEntries(entries.map(([key, , v]) => [key, v])) as unknown as MonitorConfig;
  if (!/^[0-9a-f]{32}$/.test(config.account)) throw new SpecError(`${VARS.account} is the 32-character id of the Cloudflare account.`);
  for (const k of ["from", "to"] as const) {
    if (!/^[^@\s]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(config[k])) throw new SpecError(`${VARS[k]} is an email address.`);
  }
  return config;
}

/** Cloudflare's API, in the account. */
function api(config: MonitorConfig, request: Request) {
  const call = cloudflare(config.token, request);
  return <T>(method: string, path: string, body?: unknown, raw?: BodyInit) => call<T>(method, `/accounts/${config.account}${path}`, body, raw);
}

/** The Worker's address, once deployed. */
export async function monitorUrl(config: MonitorConfig, request: Request = fetch): Promise<string> {
  const { subdomain } = await api(config, request)<{ subdomain: string }>("GET", "/workers/subdomain");
  return `https://${WORKER.name}.${subdomain}.workers.dev`;
}

export interface Deployed {
  url: string;
  database: string;
}

/** Creates or updates the Worker, its database and its schedule. Safe to run again. */
export async function deployMonitor(config: MonitorConfig, password: string, request: Request = fetch): Promise<Deployed> {
  const call = api(config, request);
  // The address must be verified, or Cloudflare refuses to deliver, and nobody would know.
  const addresses = await call<{ email: string; verified: string | null }[]>("GET", "/email/routing/addresses");
  const target = addresses.find((a) => a.email.toLowerCase() === config.to.toLowerCase());
  if (!target) throw new SpecError(`${config.to} is not a destination address of Email Routing in this account. Add it there first.`);
  if (!target.verified) throw new SpecError(`${config.to} is not verified yet: open the email Cloudflare sent there and follow its link. Nothing was changed.`);

  const found = await call<{ uuid: string; name: string }[]>("GET", `/d1/database?name=${WORKER.database}`);
  const database = found.find((d) => d.name === WORKER.database)?.uuid
    ?? (await call<{ uuid: string }>("POST", "/d1/database", { name: WORKER.database })).uuid;
  await call("POST", `/d1/database/${database}/query`, {
    sql: "CREATE TABLE IF NOT EXISTS checks (name TEXT PRIMARY KEY, last_seen INTEGER NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL DEFAULT '', alerted INTEGER NOT NULL DEFAULT 0)",
  });

  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify({
    main_module: "worker.js",
    compatibility_date: WORKER.compatibilityDate,
    bindings: [
      { type: "d1", name: "DB", id: database },
      { type: "send_email", name: "ALERT", destination_address: config.to },
      { type: "secret_text", name: "PING_KEY", text: pingKey(password) },
      { type: "plain_text", name: "FROM", text: config.from },
      { type: "plain_text", name: "TO", text: config.to },
    ],
  })], { type: "application/json" }));
  form.append("worker.js", new Blob([workerSource()], { type: "application/javascript+module" }), "worker.js");
  await call("PUT", `/workers/scripts/${WORKER.name}`, undefined, form);
  await call("PUT", `/workers/scripts/${WORKER.name}/schedules`, [{ cron: "* * * * *" }]);
  await call("POST", `/workers/scripts/${WORKER.name}/subdomain`, { enabled: true });
  const { subdomain } = await call<{ subdomain: string }>("GET", "/workers/subdomain");
  if (!subdomain) throw new SpecError("This Cloudflare account has no workers.dev subdomain yet: open Workers & Pages once in the dashboard to get one.");
  return { url: `https://${WORKER.name}.${subdomain}.workers.dev`, database };
}

export function cloudflareMonitor(config: MonitorConfig, request: Request = fetch): Monitor {
  return {
    plan: () => [
      `Would create or update the Cloudflare Worker '${WORKER.name}' and its D1 database in account ${config.account} (free plan).`,
      `Emails go from ${config.from} to ${config.to}.`,
    ],
    endpoint: async () => ({ url: await monitorUrl(config, request) }),
    deploy: async (password) => ({ url: (await deployMonitor(config, password, request)).url }),
  };
}
