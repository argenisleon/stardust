import { createHash } from "node:crypto";
import type { BackupConfig } from "./backup.js";
import type { Kubectl } from "./ingress.js";
import { CERT_EXPIRES, POSTGRES } from "./postgres.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * A watch that lives outside every cluster: a Cloudflare Worker that each
 * cluster tells, every minute, whether its databases are in sync with the
 * other cluster. It sends an email when a cluster reports a problem, and also
 * when a cluster stops reporting at all, which is what a lost cloud looks like.
 * One email per incident, and another when it is over.
 *
 * Free on Cloudflare's plan: the Worker, its D1 database and the email to an
 * address verified in Email Routing.
 */

type Obj = Record<string, unknown>;

export const MONITOR = {
  worker: "stardust-monitor",
  database: "stardust-monitor",
  /** A cluster that has not reported in this long is taken as lost. */
  staleMs: 3 * 60_000,
  namespace: POSTGRES.namespace,
  image: "docker.io/alpine/k8s:1.37.3@sha256:13dc944ef9f90986517337e9145e0f25457a825ff2b5c285e06252542326e5aa",
  /** A copied replication certificate this close to expiring is a problem already. */
  certificateDays: 15,
  compatibilityDate: "2026-11-01",
};

export interface Check {
  name: string;
  last_seen: number;
  ok: number;
  detail: string;
  alerted: number;
}

export interface Alert {
  name: string;
  /** "down" opens an incident; "up" closes it. */
  kind: "down" | "up";
  subject: string;
  text: string;
}

/**
 * What to tell, and to whom, from the last report of each cluster. Runs in the
 * Worker: it must stay self-contained, because its source is copied there.
 */
export function decide(checks: Check[], now: number, staleMs: number): Alert[] {
  const alerts: Alert[] = [];
  for (const c of checks) {
    const silent = now - c.last_seen > staleMs;
    const bad = silent || !c.ok;
    const minutes = Math.round((now - c.last_seen) / 60000);
    if (bad && !c.alerted) {
      alerts.push({
        name: c.name, kind: "down",
        subject: silent ? `[stardust] ${c.name}: no responde` : `[stardust] ${c.name}: sin sincronía`,
        text: silent
          ? `El clúster ${c.name} no ha dado señal desde hace ${minutes} minutos. Puede haberse caído su nube: revise si hay que promover la réplica del otro clúster.\n\nÚltimo estado que informó: ${c.ok ? "todo en sincronía" : c.detail}`
          : `El clúster ${c.name} sigue respondiendo, pero informa:\n\n${c.detail}\n\nMientras dure, perder ese clúster puede costar datos.`,
      });
    } else if (!bad && c.alerted) {
      alerts.push({ name: c.name, kind: "up", subject: `[stardust] ${c.name}: resuelto`, text: `El clúster ${c.name} vuelve a informar que todo está en sincronía.` });
    }
  }
  return alerts;
}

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

/** The key the clusters report with: made from the backup password, which every cluster already has. */
export const pingKey = (password: string): string => createHash("sha256").update(`stardust-monitor:${password}`).digest("hex");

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

type Request = typeof fetch;

/** Cloudflare's API, failing with its own message. */
function api(config: MonitorConfig, request: Request) {
  return async <T>(method: string, path: string, body?: unknown, raw?: BodyInit, type?: string): Promise<T> => {
    const res = await request(`https://api.cloudflare.com/client/v4/accounts/${config.account}${path}`, {
      method,
      headers: { authorization: `Bearer ${config.token}`, ...(raw ? (type ? { "content-type": type } : {}) : { "content-type": "application/json" }) },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      signal: AbortSignal.timeout(60_000),
    });
    const json = (await res.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: { message?: string }[] };
    if (!res.ok || json.success === false) throw new SpecError(`Cloudflare answered ${method} ${path}: HTTP ${res.status} ${(json.errors ?? []).map((e) => e.message).join("; ")}`.trim());
    return json.result as T;
  };
}

/** The Worker's address, once deployed. */
export async function monitorUrl(config: MonitorConfig, request: Request = fetch): Promise<string> {
  const { subdomain } = await api(config, request)<{ subdomain: string }>("GET", "/workers/subdomain");
  return `https://${MONITOR.worker}.${subdomain}.workers.dev`;
}

/** Stops watching a cluster: removes its job if it is reachable, and forgets it in the monitor. */
export async function removeCheck(spec: Spec, config: MonitorConfig, password: string, run: Kubectl | undefined, request: Request = fetch): Promise<string> {
  if (run) await run(["delete", "cronjob,secret,serviceaccount,role,rolebinding", "stardust-monitor", "-n", MONITOR.namespace, "--ignore-not-found"]);
  const res = await request(`${await monitorUrl(config, request)}/checks/${spec.name}`, {
    method: "DELETE", headers: { authorization: `Bearer ${pingKey(password)}` }, signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new SpecError(`The monitor answered HTTP ${res.status} when forgetting '${spec.name}'.`);
  return `The monitor no longer watches cluster '${spec.name}'.`;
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

  const found = await call<{ uuid: string; name: string }[]>("GET", `/d1/database?name=${MONITOR.database}`);
  const database = found.find((d) => d.name === MONITOR.database)?.uuid
    ?? (await call<{ uuid: string }>("POST", "/d1/database", { name: MONITOR.database })).uuid;
  await call("POST", `/d1/database/${database}/query`, {
    sql: "CREATE TABLE IF NOT EXISTS checks (name TEXT PRIMARY KEY, last_seen INTEGER NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL DEFAULT '', alerted INTEGER NOT NULL DEFAULT 0)",
  });

  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify({
    main_module: "worker.js",
    compatibility_date: MONITOR.compatibilityDate,
    bindings: [
      { type: "d1", name: "DB", id: database },
      { type: "send_email", name: "ALERT", destination_address: config.to },
      { type: "secret_text", name: "PING_KEY", text: pingKey(password) },
      { type: "plain_text", name: "FROM", text: config.from },
      { type: "plain_text", name: "TO", text: config.to },
    ],
  })], { type: "application/json" }));
  form.append("worker.js", new Blob([workerSource()], { type: "application/javascript+module" }), "worker.js");
  await call("PUT", `/workers/scripts/${MONITOR.worker}`, undefined, form);
  await call("PUT", `/workers/scripts/${MONITOR.worker}/schedules`, [{ cron: "* * * * *" }]);
  await call("POST", `/workers/scripts/${MONITOR.worker}/subdomain`, { enabled: true });
  const { subdomain } = await call<{ subdomain: string }>("GET", "/workers/subdomain");
  if (!subdomain) throw new SpecError("This Cloudflare account has no workers.dev subdomain yet: open Workers & Pages once in the dashboard to get one.");
  return { url: `https://${MONITOR.worker}.${subdomain}.workers.dev`, database };
}

/**
 * The check each cluster runs every minute. Finds by itself what to look at:
 * PostgreSQL databases with a replica of another cluster in their list, and
 * replicas that follow one; MySQL databases with semi-synchronous commits on,
 * and replicas of another cluster. Then reports to the monitor.
 */
export const CHECK_SCRIPT = `set -u
ns=${MONITOR.namespace}
fail=""
add() { fail="$fail\${fail:+; }$1"; }
psql_on() { kubectl exec -n "$ns" "$1" -c postgres -- psql -U postgres -tAc "$2" 2>/dev/null | tr -d '\\r'; }
for c in $(kubectl get clusters.postgresql.cnpg.io -n "$ns" -o jsonpath='{range .items[*]}{.metadata.name}{"|"}{.status.currentPrimary}{"|"}{.spec.postgresql.synchronous.standbyNamesPre[0]}{"|"}{.spec.replica.enabled}{"|"}{.spec.externalClusters[0].connectionParameters.host}{"\\n"}{end}' 2>/dev/null); do
  IFS='|' read -r name primary standby replica host <<EOF
$c
EOF
  if [ "$replica" = true ]; then
    if [ -n "$host" ]; then
      s=$(psql_on "$primary" "select status from pg_stat_wal_receiver")
      [ "$s" = streaming ] || add "PostgreSQL $name: no recibe del otro clúster (\${s:-sin conexión})"
      # postgres-replica --sync writes down when the copy expires; copies made before it did are not checked.
      expires=$(kubectl get secret -n "$ns" "$name-source-replication" -o jsonpath='{.metadata.annotations.${CERT_EXPIRES.replaceAll(".", "\\.")}}' 2>/dev/null)
      if [ -n "$expires" ] && [ "$expires" -lt $(( $(date +%s) + ${MONITOR.certificateDays * 86400} )) ]; then
        add "PostgreSQL $name: su certificado copiado vence en menos de ${MONITOR.certificateDays} días; repita postgres-replica --sync"
      fi
    fi
  elif [ -n "$standby" ]; then
    s=$(psql_on "$primary" "select sync_state from pg_stat_replication where application_name = '$standby'")
    [ "$s" = sync ] || add "PostgreSQL $name: la réplica $standby no está en sincronía (\${s:-sin conexión})"
  fi
done
for m in $(kubectl get statefulset -n "$ns" -l stardust.dev/mysql -o jsonpath='{range .items[*]}{.metadata.name}{"|"}{.metadata.annotations.stardust\\.dev/replica-of}{"|"}{.metadata.annotations.stardust\\.dev/promoted}{"\\n"}{end}' 2>/dev/null); do
  IFS='|' read -r name of promoted <<EOF
$m
EOF
  q() { kubectl exec -n "$ns" "$name-0" -c mysql -- sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B -e "$1"' sh "$1" 2>/dev/null | tr -d '\\r'; }
  if [ -n "$of" ] && [ "$promoted" != true ]; then
    s=$(q "SELECT SERVICE_STATE FROM performance_schema.replication_connection_status")
    [ "$s" = ON ] || add "MySQL $name: no recibe de $of (\${s:-sin replicación})"
  elif [ "$(q "SELECT @@rpl_semi_sync_source_enabled")" = 1 ]; then
    n=$(q "SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME = 'Rpl_semi_sync_source_clients'")
    [ "\${n:-0}" -ge 1 ] 2>/dev/null || add "MySQL $name: ninguna réplica conectada"
  fi
done
ok=true; [ -n "$fail" ] && ok=false
detail=$(printf '%s' "$fail" | tr '"\\\\' "''" | cut -c1-900)
curl -fsS -m 20 -X POST -H "authorization: Bearer $KEY" -H 'content-type: application/json' --data "{\\"ok\\":$ok,\\"detail\\":\\"$detail\\"}" "$URL/ping/$CLUSTER" >/dev/null
echo "reported ok=$ok $detail"
`;

const meta = (name: string) => ({ name, namespace: MONITOR.namespace, labels: { "app.kubernetes.io/managed-by": "stardust" } });

/** What a cluster needs to report: the address and key, permissions in its databases namespace, and the job. */
export function checkManifests(cluster: string, url: string, key: string): Obj[] {
  const name = "stardust-monitor";
  return [
    { apiVersion: "v1", kind: "Secret", metadata: meta(name), type: "Opaque", stringData: { url, key, cluster } },
    { apiVersion: "v1", kind: "ServiceAccount", metadata: meta(name) },
    {
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: meta(name),
      rules: [
        { apiGroups: ["postgresql.cnpg.io"], resources: ["clusters"], verbs: ["get", "list"] },
        { apiGroups: ["apps"], resources: ["statefulsets"], verbs: ["get", "list"] },
        { apiGroups: [""], resources: ["pods"], verbs: ["get"] },
        // To ask the databases what only they know, as the stardust commands do.
        { apiGroups: [""], resources: ["pods/exec"], verbs: ["create"] },
        // Only to read the expiry of a copied replication certificate.
        { apiGroups: [""], resources: ["secrets"], verbs: ["get"] },
      ],
    },
    {
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: meta(name),
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name },
      subjects: [{ kind: "ServiceAccount", name, namespace: MONITOR.namespace }],
    },
    {
      apiVersion: "batch/v1", kind: "CronJob", metadata: meta(name),
      spec: {
        schedule: "* * * * *", concurrencyPolicy: "Forbid", successfulJobsHistoryLimit: 1, failedJobsHistoryLimit: 3,
        jobTemplate: {
          spec: {
            backoffLimit: 0, activeDeadlineSeconds: 50, ttlSecondsAfterFinished: 600,
            template: {
              spec: {
                serviceAccountName: name, restartPolicy: "Never",
                securityContext: { runAsNonRoot: true, runAsUser: 65534, seccompProfile: { type: "RuntimeDefault" } },
                containers: [{
                  name: "check", image: MONITOR.image, command: ["sh", "-c", CHECK_SCRIPT],
                  env: [
                    ...["url", "key", "cluster"].map((k) => ({ name: k.toUpperCase(), valueFrom: { secretKeyRef: { name, key: k } } })),
                    // kubectl keeps a cache in the home directory, which this user does not have.
                    { name: "HOME", value: "/tmp" },
                  ],
                  securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
                  resources: { requests: { cpu: "20m", memory: "32Mi" }, limits: { memory: "128Mi" } },
                }],
              },
            },
          },
        },
      },
    },
  ];
}

/** Installs the check in a cluster, once the monitor is deployed. */
export async function installCheck(spec: Spec, backup: BackupConfig, url: string, run: Kubectl): Promise<string> {
  if (!(await run(["get", "namespace", MONITOR.namespace, "--ignore-not-found", "-o", "name"])).trim()) {
    throw new SpecError(`Cluster '${spec.name}' has no databases yet: install PostgreSQL or MySQL first.`);
  }
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: checkManifests(spec.name, url, pingKey(backup.password)) }));
  // A first report now, rather than in up to a minute.
  await run(["create", "job", `stardust-monitor-${Date.now().toString(36)}`, "--from=cronjob/stardust-monitor", "-n", MONITOR.namespace]);
  return [
    `Cluster '${spec.name}' reports to the monitor every minute.`,
    `If it stops for ${MONITOR.staleMs / 60000} minutes, or a replica falls out of sync, an email goes out.`,
  ].join("\n");
}
