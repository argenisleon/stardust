import type { Kubectl } from "./ingress.js";

/**
 * The queries slower than `slowQueries` seconds of a database of the platform (platform.mysql[] and
 * platform.postgres[] in the spec), in the logs of its pods: so they reach logs, app_logs and the
 * witness's VictoriaLogs, which only take what a container writes to its output.
 *
 * MySQL writes its error log to its output, but its slow query log only to a file: kubectl logs and
 * Vector never see it. It cannot write it to /dev/stderr, which belongs to root while mysqld runs as
 * mysql. So it writes it to a folder of the pod's memory-backed disk, and a small container of the same
 * image prints each new line (tail -F) and empties the file when it passes 50 MiB. Turning it on or off
 * changes the pod: MySQL restarts, about a minute offline with its one instance.
 *
 * PostgreSQL (CloudNativePG) writes everything to its output as JSON lines, slow statements included
 * once log_min_duration_statement is set; it takes the change without a restart.
 */

type Obj = Record<string, unknown>;

export const SLOW = {
  container: "slow-queries",
  volume: "slow-queries",
  dir: "/var/log/mysql-slow",
  file: "/var/log/mysql-slow/slow.log",
  /** Past this the file is emptied: its lines are already in the container's output. */
  maxBytes: 50 * 1024 * 1024,
};
const NAMESPACE = "databases";
const MYSQL_FLAG = /^--(slow-query-log|long-query-time|slow-query-log-file|log-slow-extra)(=|$)/;

/** What mysqld is started with to keep the slow queries. */
const mysqlSlowArgs = (seconds: number): string[] => [`--slow-query-log=ON`, `--long-query-time=${seconds}`, `--slow-query-log-file=${SLOW.file}`];

/** The container that prints the slow query log to its output. */
function slowQueryContainer(image: string): Obj {
  // No touch: a file made here would be root's, and mysqld, which runs as mysql, could not write it. tail -F waits for it.
  const script = [
    `tail -n 0 -F ${SLOW.file} &`,
    `while sleep 300; do [ "$(stat -c %s ${SLOW.file} 2>/dev/null || echo 0)" -gt ${SLOW.maxBytes} ] && : > ${SLOW.file}; done`,
  ].join("\n");
  return {
    name: SLOW.container, image, command: ["sh", "-c", script],
    resources: { requests: { cpu: "5m", memory: "16Mi" }, limits: { memory: "64Mi" } },
    volumeMounts: [{ name: SLOW.volume, mountPath: SLOW.dir }],
  };
}

/** The parts of the MySQL StatefulSet's pod for slow queries, for databaseManifests. */
export function mysqlSlowParts(seconds: number | undefined, image: string): { args: string[]; mounts: Obj[]; containers: Obj[]; volumes: Obj[] } {
  if (!seconds) return { args: [], mounts: [], containers: [], volumes: [] };
  return {
    args: mysqlSlowArgs(seconds),
    mounts: [{ name: SLOW.volume, mountPath: SLOW.dir }],
    containers: [slowQueryContainer(image)],
    volumes: [{ name: SLOW.volume, emptyDir: { sizeLimit: "200Mi" } }],
  };
}

interface MysqlPod { spec: { template: { spec: { containers: { name: string; args?: string[] }[] } } } }

/** The threshold a running MySQL has now, or undefined when it keeps no slow queries. */
export function currentMysqlSlow(set: MysqlPod): number | undefined {
  const args = set.spec.template.spec.containers.find((c) => c.name === "mysql")?.args ?? [];
  const has = set.spec.template.spec.containers.some((c) => c.name === SLOW.container);
  const time = args.find((a) => a.startsWith("--long-query-time="));
  return has && time ? Number(time.split("=")[1]) : undefined;
}

/** The strategic merge patch that turns them on, changes the threshold, or turns them off. */
export function mysqlSlowPatch(set: MysqlPod, seconds: number | undefined, image: string): Obj {
  const args = (set.spec.template.spec.containers.find((c) => c.name === "mysql")?.args ?? []).filter((a) => !MYSQL_FLAG.test(a));
  if (seconds) {
    const parts = mysqlSlowParts(seconds, image);
    return { spec: { template: { spec: { containers: [{ name: "mysql", args: [...args, ...parts.args], volumeMounts: parts.mounts }, ...parts.containers], volumes: parts.volumes } } } };
  }
  return {
    spec: { template: { spec: {
      containers: [{ name: "mysql", args, volumeMounts: [{ $patch: "delete", mountPath: SLOW.dir }] }, { name: SLOW.container, $patch: "delete" }],
      volumes: [{ name: SLOW.volume, $patch: "delete" }],
    } } },
  };
}

/** For a MySQL already there: its slow queries as the spec says now. Says what changed, or nothing. */
export async function keepMysqlSlow(db: { name: string; slowQueries?: number }, image: string, run: Kubectl): Promise<string | undefined> {
  const raw = await run(["get", "statefulset", db.name, "-n", NAMESPACE, "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) return undefined;
  // SAFETY: kubectl get statefulset -o json answers a StatefulSet.
  const set = JSON.parse(raw) as MysqlPod;
  const now = currentMysqlSlow(set);
  if (now === db.slowQueries || (!now && !db.slowQueries)) return undefined;
  await run(["patch", "statefulset", db.name, "-n", NAMESPACE, "--type=strategic", "-p", JSON.stringify(mysqlSlowPatch(set, db.slowQueries, image))]);
  await run(["rollout", "status", `statefulset/${db.name}`, "-n", NAMESPACE, "--timeout=15m"]);
  return db.slowQueries
    ? `MySQL '${db.name}': restarted to send the queries slower than ${db.slowQueries} s to its logs.`
    : `MySQL '${db.name}': restarted without its slow query log.`;
}

/** PostgreSQL's parameter: milliseconds, as a string. */
export const postgresSlowParameters = (seconds: number | undefined): Record<string, string> =>
  seconds ? { log_min_duration_statement: String(Math.round(seconds * 1000)) } : {};

/** For a PostgreSQL already there: log_min_duration_statement as the spec says now, without a restart. */
export async function keepPostgresSlow(db: { name: string; slowQueries?: number }, run: Kubectl): Promise<string | undefined> {
  const clusters = "clusters.postgresql.cnpg.io";
  const now = (await run(["get", clusters, db.name, "-n", NAMESPACE, "--ignore-not-found", "-o", "jsonpath={.spec.postgresql.parameters.log_min_duration_statement}"])).trim();
  const wanted = postgresSlowParameters(db.slowQueries).log_min_duration_statement;
  if ((now || undefined) === wanted) return undefined;
  await run(["patch", clusters, db.name, "-n", NAMESPACE, "--type=merge", "-p", JSON.stringify({ spec: { postgresql: { parameters: { log_min_duration_statement: wanted ?? null } } } })]);
  return wanted
    ? `PostgreSQL '${db.name}': now logs the statements slower than ${db.slowQueries} s.`
    : `PostgreSQL '${db.name}': no longer logs slow statements.`;
}
