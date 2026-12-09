import { randomBytes } from "node:crypto";
import type { BackupConfig } from "./backup.js";
import type { Kubectl } from "./ingress.js";
import { mysqlSlowParts } from "./slow-queries.js";
import { encryptionKey, POSTGRES } from "./postgres.js";
import { DEFAULT_REGION, listKeys } from "./s3.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * MySQL in the cluster, for apps that need it rather than PostgreSQL: one
 * instance with its own disk and a daily dump in the backup storage.
 *
 * Simple on purpose. If its node goes away, the database waits for its disk on
 * another node (minutes), and a recovery loses what changed since the last dump.
 * For an external MySQL, give its credentials to the apps instead (their secrets file).
 *
 * The dumps are encrypted with rclone before they leave the cluster, with a key
 * made from the backup password: the key to the bucket alone does not read them.
 */

type Obj = Record<string, unknown>;
type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const MYSQL = {
  namespace: POSTGRES.namespace,
  image: "docker.io/library/mysql:8.4.13@sha256:dda33f32f0a2dce4cdbf3ffc3ea4db2a99d8f3fa4f22ad41986995f5b9fa46e5",
  rclone: "docker.io/rclone/rclone:1.76.0@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466",
  /** Every day at 03:45 UTC, as the PostgreSQL backups. */
  schedule: "45 3 * * *",
  /** With backups: hourly, at minute 45 of each hour. */
  hourly: "45 * * * *",
  keepDays: 30,
  /** With backups: hourly, the dumps of other hours are kept this long; those of the 03 and 04 hours as long as the daily ones. */
  keepHourlyDays: 2,
  usdPerGib: POSTGRES.usdPerGib,
  secret: "stardust-mysql-backups",
  database: "app",
  user: "app",
};

const { namespace } = MYSQL;
const labels = { "app.kubernetes.io/managed-by": "stardust" };
const meta = (name: string, extra: Record<string, string> = {}) => ({ name, namespace, labels: { ...labels, ...extra } });
const inDb = ["-n", namespace];
const SUFFIX = ".sql.gz";
const STAMP = /^\d{8}t\d{6}z$/;
const stamp = (at: Date): string => `${at.toISOString().slice(0, 19).replace(/[-:]/g, "").toLowerCase()}z`;

/** Where a replica of another cluster reads that cluster's certificate authority. */
export const SOURCE_DIR = "/etc/mysql-source";

/** Inside the bucket: one folder per cluster, one per database. */
export const folder = (cluster: string) => `mysql/${cluster}`;
export const hostOf = (name: string) => `${name}.${namespace}.svc.cluster.local`;

export interface Database {
  name: string;
  /** GiB of its disk. */
  size: number;
  /** How often it is dumped: daily unless told. */
  backups?: "daily" | "hourly";
  /** Queries slower than this many seconds go to its logs (slow-queries.ts). */
  slowQueries?: number;
}

/** When the dumps of a database are made. */
const scheduleOf = (db: Pick<Database, "backups">): string => (db.backups === "hourly" ? MYSQL.hourly : MYSQL.schedule);

export function checkDatabase(db: Database): void {
  if (!/^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/.test(db.name)) throw new SpecError("--name is up to 32 lowercase letters, digits and hyphens, starting with a letter.");
  if (!Number.isInteger(db.size) || db.size < 1 || db.size > 16384) throw new SpecError("--size is a whole number of GiB, at least 1.");
}

/** The key to the bucket, where this cluster writes, and the key the dumps are encrypted with. */
export function baseManifests(config: BackupConfig, cluster: string): Obj[] {
  return [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { ...labels, "pod-security.kubernetes.io/enforce": "baseline" } } },
    {
      apiVersion: "v1", kind: "Secret", metadata: meta(MYSQL.secret), type: "Opaque",
      stringData: {
        endpoint: config.endpoint,
        // Never guessed from the host: on R2 its first label is the account. See backup.ts.
        region: config.region ?? DEFAULT_REGION,
        bucket: config.bucket,
        cluster,
        "access-key": config.accessKey,
        "secret-key": config.secretKey,
        "crypt-key": encryptionKey(config.password),
      },
    },
  ];
}

/** Two rclone remotes: `store`, the bucket, and `safe`, which encrypts into `mysql/<cluster>` of it. */
function rcloneEnv(cluster?: string): Obj[] {
  const fromSecret = (name: string, key: string) => ({ name, valueFrom: { secretKeyRef: { name: MYSQL.secret, key } } });
  return [
    fromSecret("BUCKET", "bucket"),
    cluster ? { name: "CLUSTER", value: cluster } : fromSecret("CLUSTER", "cluster"),
    fromSecret("CRYPT_KEY", "crypt-key"),
    { name: "RCLONE_CONFIG_STORE_TYPE", value: "s3" },
    { name: "RCLONE_CONFIG_STORE_PROVIDER", value: "Other" },
    fromSecret("RCLONE_CONFIG_STORE_ENDPOINT", "endpoint"),
    fromSecret("RCLONE_CONFIG_STORE_REGION", "region"),
    fromSecret("RCLONE_CONFIG_STORE_ACCESS_KEY_ID", "access-key"),
    fromSecret("RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY", "secret-key"),
    { name: "RCLONE_CONFIG_STORE_NO_CHECK_BUCKET", value: "true" },
    { name: "RCLONE_CONFIG_SAFE_TYPE", value: "crypt" },
    // The names stay readable, so the dumps can be listed without the password.
    { name: "RCLONE_CONFIG_SAFE_FILENAME_ENCRYPTION", value: "off" },
    { name: "RCLONE_CONFIG_SAFE_DIRECTORY_NAME_ENCRYPTION", value: "false" },
  ];
}
/** rclone wants the password in its own obscured form. */
const safeRemote = `export RCLONE_CONFIG_SAFE_REMOTE="store:$BUCKET/mysql/$CLUSTER" RCLONE_CONFIG_SAFE_PASSWORD="$(rclone obscure "$CRYPT_KEY")"`;

/** The mysql tools read the password from MYSQL_PWD, so it is not on the command line. */
const withSecret = (db: string) => ({ name: "MYSQL_PWD", valueFrom: { secretKeyRef: { name: `${db}-app`, key: "root-password" } } });
const pod = { securityContext: { seccompProfile: { type: "RuntimeDefault" } } };
const dumpVolume = { name: "dump", emptyDir: {} };
const mounted = { volumeMounts: [{ name: "dump", mountPath: "/dump" }] };

/** The database, how to reach it, and its dumps. */
export function databaseManifests(db: Database, password: string, root: string): Obj[] {
  const selector = { "stardust.dev/mysql": db.name };
  const slow = mysqlSlowParts(db.slowQueries, MYSQL.image);
  const host = hostOf(db.name);
  return [
    {
      apiVersion: "v1", kind: "Secret", metadata: meta(`${db.name}-app`), type: "Opaque",
      // The same keys as the secrets of the PostgreSQL databases.
      stringData: {
        username: MYSQL.user, password, dbname: MYSQL.database, host, port: "3306",
        uri: `mysql://${MYSQL.user}:${password}@${host}:3306/${MYSQL.database}`,
        "root-password": root,
      },
    },
    { apiVersion: "v1", kind: "Service", metadata: meta(db.name, selector), spec: { selector, ports: [{ name: "mysql", port: 3306 }] } },
    {
      apiVersion: "apps/v1", kind: "StatefulSet", metadata: meta(db.name, selector),
      spec: {
        serviceName: db.name, replicas: 1,
        selector: { matchLabels: selector },
        template: {
          metadata: { labels: { ...labels, ...selector } },
          spec: {
            ...pod,
            // The image starts as root and changes to its user mysql (999), which must own the disk.
            securityContext: { ...pod.securityContext, fsGroup: 999 },
            // MySQL needs time to write what it has in memory.
            terminationGracePeriodSeconds: 120,
            containers: [{
              name: "mysql", image: MYSQL.image,
              args: ["--character-set-server=utf8mb4", "--collation-server=utf8mb4_0900_ai_ci", ...slow.args],
              env: [
                { name: "MYSQL_ROOT_PASSWORD", valueFrom: { secretKeyRef: { name: `${db.name}-app`, key: "root-password" } } },
                { name: "MYSQL_DATABASE", value: MYSQL.database },
                { name: "MYSQL_USER", value: MYSQL.user },
                { name: "MYSQL_PASSWORD", valueFrom: { secretKeyRef: { name: `${db.name}-app`, key: "password" } } },
              ],
              ports: [{ name: "mysql", containerPort: 3306 }],
              // While it prepares a new disk it does not listen on the network.
              readinessProbe: { tcpSocket: { port: 3306 }, periodSeconds: 5 },
              resources: { requests: { cpu: "100m", memory: "512Mi" }, limits: { memory: "1Gi" } },
              volumeMounts: [{ name: "data", mountPath: "/var/lib/mysql" }, { name: "source", mountPath: SOURCE_DIR, readOnly: true }, ...slow.mounts],
            }, ...slow.containers],
            // The certificate authority of the database it follows, if it is a replica of another cluster (mysql-sync.ts).
            volumes: [{ name: "source", secret: { secretName: `${db.name}-source`, optional: true } }, ...slow.volumes],
          },
        },
        volumeClaimTemplates: [{
          metadata: { name: "data", labels },
          spec: { accessModes: ["ReadWriteOnce"], storageClassName: "stardust", resources: { requests: { storage: `${db.size}Gi` } } },
        }],
      },
    },
    {
      apiVersion: "batch/v1", kind: "CronJob", metadata: meta(`${db.name}-backup`, selector),
      spec: {
        schedule: scheduleOf(db), timeZone: "Etc/UTC", concurrencyPolicy: "Forbid",
        successfulJobsHistoryLimit: 3, failedJobsHistoryLimit: 3,
        jobTemplate: { spec: backupJobSpec(db.name) },
      },
    },
  ];
}

/** Dumps the database without stopping it, then encrypts the dump into the bucket and drops the old ones. */
export function backupJobSpec(name: string): Obj {
  return {
    backoffLimit: 1, ttlSecondsAfterFinished: 7 * 24 * 3600,
    template: {
      metadata: { labels },
      spec: {
        ...pod, restartPolicy: "Never",
        initContainers: [{
          name: "dump", image: MYSQL.image, ...mounted,
          env: [withSecret(name)],
          command: ["sh", "-c", `mysqldump -h ${hostOf(name)} -u root --single-transaction --quick --routines --triggers --events --no-tablespaces --set-gtid-purged=OFF ${MYSQL.database} > /dump/dump.sql`],
        }],
        containers: [{
          name: "upload", image: MYSQL.rclone, ...mounted,
          env: rcloneEnv(),
          command: ["sh", "-c", [
            "set -e",
            safeRemote,
            "gzip /dump/dump.sql",
            `rclone copyto /dump/dump.sql.gz "safe:${name}/$(date -u +%Y%m%dt%H%M%Sz)${SUFFIX}"`,
            // After the new one is saved, so there is always one left.
            `rclone delete --min-age ${MYSQL.keepDays}d "safe:${name}/"`,
            // Hourly dumps: past a few days only those of each day's 03 and 04 hours stay, as if they were daily.
            // Daily ones start at 03:45 (04 when the dump is slow), so this deletes none of them.
            `rclone delete --min-age ${MYSQL.keepHourlyDays}d --exclude "*t0[34]*" "safe:${name}/"`,
          ].join("\n")],
        }],
        volumes: [dumpVolume],
      },
    },
  };
}

/** Loads a dump of `from`, in the folder of cluster `cluster`, into database `name`. */
export function restoreJob(name: string, jobName: string, cluster: string, file: string): Obj {
  return {
    apiVersion: "batch/v1", kind: "Job", metadata: meta(jobName),
    spec: {
      backoffLimit: 0, ttlSecondsAfterFinished: 7 * 24 * 3600,
      template: {
        metadata: { labels },
        spec: {
          ...pod, restartPolicy: "Never",
          initContainers: [{
            name: "download", image: MYSQL.rclone, ...mounted,
            env: rcloneEnv(cluster),
            command: ["sh", "-c", ["set -e", safeRemote, `rclone copyto "safe:${file}" /dump/dump.sql.gz`, "gunzip /dump/dump.sql.gz"].join("\n")],
          }],
          containers: [{
            name: "load", image: MYSQL.image, ...mounted,
            env: [withSecret(name)],
            command: ["sh", "-c", `mysql -h ${hostOf(name)} -u root ${MYSQL.database} < /dump/dump.sql`],
          }],
          volumes: [dumpVolume],
        },
      },
    },
  };
}

export interface Options {
  log?: (message: string) => void;
  sleep?: Sleep;
  now?: () => Date;
  request?: typeof fetch;
  /** Passwords of a new database; random by default. */
  password?: () => string;
}

const apply = (run: Kubectl, items: Obj[]) => run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
const newPassword = () => randomBytes(24).toString("hex");

export async function installMysql(spec: Spec, config: BackupConfig, run: Kubectl): Promise<string> {
  if (!(await run(["get", "storageclass", "stardust", "--ignore-not-found", "-o", "name"])).trim()) throw new SpecError("The databases need disks: add storage to the platform section of the spec and run platform.");
  // With another password, the dumps already saved could not be read.
  const old = (await run(["get", "secret", MYSQL.secret, ...inDb, "--ignore-not-found", "-o", "jsonpath={.data.crypt-key}"])).trim();
  if (old && Buffer.from(old, "base64").toString() !== encryptionKey(config.password)) throw new SpecError("STARDUST_BACKUP_PASSWORD is not the one the MySQL databases of this cluster are backed up with. Nothing was changed.");
  await apply(run, baseManifests(config, spec.name));
  return "MySQL can be used. Its databases are the ones of the platform section of the spec.";
}

async function requireInstalled(run: Kubectl): Promise<void> {
  if (!(await run(["get", "secret", MYSQL.secret, ...inDb, "--ignore-not-found", "-o", "name"])).trim()) throw new SpecError("MySQL is not set up in this cluster: add the database to the platform section of the spec and run platform.");
}

/** Its secret has the name of the secret of a PostgreSQL database too: neither may take the name of the other. */
const taken = async (run: Kubectl, name: string) =>
  (await run(["get", `statefulset/${name}`, `secret/${name}-app`, ...inDb, "--ignore-not-found", "-o", "name"])).trim() !== "";
const isMysql = async (run: Kubectl, name: string) => (await run(["get", "cronjob", `${name}-backup`, ...inDb, "--ignore-not-found", "-o", "name"])).trim() !== "";

async function waitJob(run: Kubectl, job: string, what: string, sleep: Sleep): Promise<void> {
  for (let i = 0; i < 720; i++) {
    const { status } = JSON.parse(await run(["get", "job", job, ...inDb, "-o", "json"])) as { status?: { succeeded?: number; failed?: number } };
    if (status?.succeeded) return;
    if (status?.failed) throw new SpecError(`${what} failed; see kubectl -n ${namespace} logs job/${job} --all-containers.`);
    await sleep(5_000);
  }
  throw new SpecError(`${what} did not end in an hour; see kubectl -n ${namespace} get job ${job}.`);
}

/** A dump now, besides the daily one. */
export async function backupDatabase(name: string, run: Kubectl, opts: Options = {}): Promise<string> {
  const { sleep = realSleep, now = () => new Date() } = opts;
  await requireInstalled(run);
  if (!(await isMysql(run, name))) throw new SpecError(`There is no MySQL database '${name}'.`);
  const job = `${name}-backup-${stamp(now())}`.slice(0, 63);
  await run(["create", "job", job, `--from=cronjob/${name}-backup`, ...inDb]);
  await waitJob(run, job, `The backup of '${name}'`, sleep);
  return `Saved a dump of '${name}'.`;
}

/** For a database already there: dumped as often as the spec says now. Says what changed, or nothing. */
export async function keepSchedule(db: Database, run: Kubectl): Promise<string | undefined> {
  const now = (await run(["get", "cronjob", `${db.name}-backup`, ...inDb, "--ignore-not-found", "-o", "jsonpath={.spec.schedule}"])).trim();
  const wanted = scheduleOf(db);
  // Without its job (a copy of another cluster's, not promoted yet) there is nothing to change.
  if (!now || now === wanted) return undefined;
  // The job too: one made before hourly dumps existed would keep every one of them for 30 days.
  await run(["patch", "cronjob", `${db.name}-backup`, ...inDb, "--type=merge", "-p", JSON.stringify({ spec: { schedule: wanted, jobTemplate: { spec: backupJobSpec(db.name) } } })]);
  return `MySQL '${db.name}': now dumped ${db.backups === "hourly" ? "every hour" : "every day"}.`;
}

async function create(db: Database, run: Kubectl, opts: Options): Promise<void> {
  const { log = () => {}, password = newPassword } = opts;
  if (await taken(run, db.name)) throw new SpecError(`There is already a database '${db.name}'. Nothing was changed.`);
  log("Creating the database");
  await apply(run, databaseManifests(db, password(), password()));
  await run(["rollout", "status", `statefulset/${db.name}`, ...inDb, "--timeout=15m"]);
}

const howToConnect = (name: string) => [
  `Its address and password are in the secret ${name}-app of namespace ${namespace}; it only works inside the cluster.`,
  `To use it from an app, set database: ${name} on the app in the spec and deploy the apps again.`,
].join("\n");

export async function createDatabase(db: Database, run: Kubectl, opts: Options = {}): Promise<string> {
  checkDatabase(db);
  await requireInstalled(run);
  await create(db, run, opts);
  return [`MySQL database '${db.name}' is running. It is dumped ${db.backups === "hourly" ? "every hour at minute 45" : "every day at 03:45 UTC"}; mysql-backup does it now.`, howToConnect(db.name)].join("\n");
}

/** The dumps a cluster saved, oldest first, as "<database>/<moment>". */
export async function listDumps(config: BackupConfig, cluster: string, opts: Options = {}): Promise<string[]> {
  if (!/^[a-z0-9-]{1,63}$/.test(cluster)) throw new SpecError("--from-cluster is the name of a cluster.");
  const keys = await listKeys(config, `${folder(cluster)}/`, opts.request);
  return keys
    .map((k) => k.replace(/\.bin$/, ""))
    .filter((k) => k.endsWith(SUFFIX) && /^[a-z0-9-]+\/[^/]+$/.test(k) && STAMP.test(k.split("/")[1]!.slice(0, -SUFFIX.length)))
    .map((k) => k.slice(0, -SUFFIX.length))
    .sort((a, b) => a.split("/")[1]!.localeCompare(b.split("/")[1]!) || a.localeCompare(b));
}

export interface RestoreRequest extends Database {
  from: string;
  fromCluster?: string;
  /** The newest dump from before this moment; without it, the newest. */
  at?: string;
}

/** Creates another database with a dump of one. Never writes over it. */
export async function restoreDatabase(spec: Spec, config: BackupConfig, req: RestoreRequest, run: Kubectl, opts: Options = {}): Promise<string> {
  const { now = () => new Date(), log = () => {}, sleep = realSleep } = opts;
  checkDatabase(req);
  const { checkMoment } = await import("./postgres.js");
  const at = checkMoment(req.at, now());
  const cluster = req.fromCluster ?? spec.name;
  await requireInstalled(run);
  if (await taken(run, req.name)) throw new SpecError(`There is already a database '${req.name}'. Nothing was changed.`);
  const all = await listDumps(config, cluster, opts);
  const dumps = all.filter((d) => d.startsWith(`${req.from}/`));
  const dump = dumps.filter((d) => !at || d.split("/")[1]! <= stamp(new Date(at))).at(-1);
  if (!dump) throw new SpecError(`There are no dumps of '${req.from}'${at && dumps.length ? ` from before ${at}` : ""} in cluster '${cluster}'. There are: ${all.join(", ") || "none"}.`);
  await create({ name: req.name, size: req.size, ...(req.backups ? { backups: req.backups } : {}) }, run, opts);
  log(`Loading '${dump}' of cluster '${cluster}'`);
  const job = `${req.name}-restore-${stamp(now())}`.slice(0, 63);
  await apply(run, [restoreJob(req.name, job, cluster, `${dump}${SUFFIX}`)]);
  await waitJob(run, job, `Loading '${dump}'`, sleep);
  return [`MySQL database '${req.name}' has the data of '${dump}' of cluster '${cluster}'.`, howToConnect(req.name)].join("\n");
}
