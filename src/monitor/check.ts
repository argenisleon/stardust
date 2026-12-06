import { createHash } from "node:crypto";
import type { BackupConfig } from "../backup.js";
import type { Kubectl } from "../ingress.js";
import { CERT_EXPIRES, POSTGRES } from "../postgres.js";
import { SpecError, type Spec } from "../spec.js";

/**
 * What runs in each cluster, whichever monitor it reports to: a job that
 * tells the monitor every minute whether its databases are in sync with the
 * other cluster. The monitor sends an email when a cluster reports a problem,
 * and also when a cluster stops reporting at all, which is what a lost cloud
 * looks like.
 *
 * The monitor answers POST /ping/<cluster> and DELETE /checks/<cluster>, with
 * the key of pingKey as a bearer token.
 */

type Obj = Record<string, unknown>;

/** Where the clusters reach the monitor, and the certificate to trust it by when it is its own (the witness). */
export interface Endpoint {
  url: string;
  ca?: string;
}

export const MONITOR = {
  /** A cluster that has not reported in this long is taken as lost. */
  staleMs: 3 * 60_000,
  namespace: POSTGRES.namespace,
  image: "docker.io/alpine/k8s:1.37.3@sha256:13dc944ef9f90986517337e9145e0f25457a825ff2b5c285e06252542326e5aa",
  /** A copied replication certificate this close to expiring is a problem already. */
  certificateDays: 15,
};

/** The key the clusters report with: made from the backup password, which every cluster already has. */
export const pingKey = (password: string): string => createHash("sha256").update(`stardust-monitor:${password}`).digest("hex");

/** Stops watching a cluster: removes its job if it is reachable, and forgets it in the monitor. */
export async function removeCheck(spec: Spec, endpoint: Endpoint, password: string, run: Kubectl | undefined, request: typeof fetch = fetch): Promise<string> {
  if (run) await run(["delete", "cronjob,secret,serviceaccount,role,rolebinding", "stardust-monitor", "-n", MONITOR.namespace, "--ignore-not-found"]);
  const res = await request(`${endpoint.url}/checks/${spec.name}`, {
    method: "DELETE", headers: { authorization: `Bearer ${pingKey(password)}` }, signal: AbortSignal.timeout(30_000),
    ...(endpoint.ca ? { tls: { ca: endpoint.ca } } : {}),
  });
  if (!res.ok) throw new SpecError(`The monitor answered HTTP ${res.status} when forgetting '${spec.name}'.`);
  return `The monitor no longer watches cluster '${spec.name}'.`;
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
        add "PostgreSQL $name: su certificado copiado vence en menos de ${MONITOR.certificateDays} días; repita apply de este clúster (o postgres-replica --sync)"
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
# A monitor with a certificate of its own (the witness): trust that one, and only it.
trust=""
if [ -n "\${CA:-}" ]; then printf '%s\\n' "$CA" > /tmp/monitor-ca.pem; trust="--cacert /tmp/monitor-ca.pem"; fi
curl $trust -fsS -m 20 -X POST -H "authorization: Bearer $KEY" -H 'content-type: application/json' --data "{\\"ok\\":$ok,\\"detail\\":\\"$detail\\"}" "$URL/ping/$CLUSTER" >/dev/null
echo "reported ok=$ok $detail"
`;

const meta = (name: string) => ({ name, namespace: MONITOR.namespace, labels: { "app.kubernetes.io/managed-by": "stardust" } });

/** What a cluster needs to report: the address and key, permissions in its databases namespace, and the job. */
export function checkManifests(cluster: string, endpoint: Endpoint, key: string): Obj[] {
  const name = "stardust-monitor";
  return [
    { apiVersion: "v1", kind: "Secret", metadata: meta(name), type: "Opaque", stringData: { url: endpoint.url, key, cluster, ...(endpoint.ca ? { ca: endpoint.ca } : {}) } },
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
                    { name: "CA", valueFrom: { secretKeyRef: { name, key: "ca", optional: true } } },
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
export async function installCheck(spec: Spec, backup: BackupConfig, endpoint: Endpoint, run: Kubectl): Promise<string> {
  if (!(await run(["get", "namespace", MONITOR.namespace, "--ignore-not-found", "-o", "name"])).trim()) {
    throw new SpecError(`Cluster '${spec.name}' has no databases yet: install PostgreSQL or MySQL first.`);
  }
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: checkManifests(spec.name, endpoint, pingKey(backup.password)) }));
  // A first report now, rather than in up to a minute.
  await run(["create", "job", `stardust-monitor-${Date.now().toString(36)}`, "--from=cronjob/stardust-monitor", "-n", MONITOR.namespace]);
  return [
    `Cluster '${spec.name}' reports to the monitor every minute.`,
    `If it stops for ${MONITOR.staleMs / 60000} minutes, or a replica falls out of sync, an email goes out.`,
  ].join("\n");
}
