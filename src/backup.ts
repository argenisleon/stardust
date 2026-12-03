import { CANINE, type Kubectl } from "./canine.js";
import { SpecError } from "./spec.js";

/**
 * Backups of Canine's database in S3-compatible storage such as DigitalOcean
 * Spaces. They are encrypted before leaving the cluster, because Canine keeps
 * GitHub tokens and environment variables in plain text.
 */

type Obj = Record<string, unknown>;

export const BACKUP = {
  name: "canine-backup",
  restoreName: "canine-restore",
  rcloneImage: "docker.io/rclone/rclone:1.76.0@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466",
  schedule: "15 3 * * *",
  keepDays: 30,
};

const VARS = {
  endpoint: "STARDUST_BACKUP_ENDPOINT",
  bucket: "STARDUST_BACKUP_BUCKET",
  accessKey: "STARDUST_BACKUP_ACCESS_KEY",
  secretKey: "STARDUST_BACKUP_SECRET_KEY",
  password: "STARDUST_BACKUP_PASSWORD",
} as const;

const PING = "STARDUST_BACKUP_PING_URL";

/** pingUrl is opened after each good backup; a monitor that stops hearing it raises the alarm. */
export type BackupConfig = Record<keyof typeof VARS, string> & { pingUrl?: string };

/** Undefined when backups are not configured at all; half a configuration is an error. */
export function backupConfig(env: Record<string, string | undefined> = process.env): BackupConfig | undefined {
  const entries = Object.entries(VARS).map(([key, name]) => [key, name, env[name]?.trim() ?? ""] as const);
  const pingUrl = env[PING]?.trim() || undefined;
  if (entries.every(([, , value]) => !value) && !pingUrl) return undefined;
  const missing = entries.filter(([, , value]) => !value).map(([, name]) => name);
  if (missing.length) throw new SpecError(`Backups need all their variables; missing: ${missing.join(", ")}.`);
  const config = Object.fromEntries(entries.map(([key, , value]) => [key, value])) as BackupConfig;
  if (!/^[a-z0-9.-]+$/i.test(config.endpoint)) throw new SpecError(`${VARS.endpoint} is a host name such as nyc3.digitaloceanspaces.com, without https:// or the bucket.`);
  if (!/^[a-z0-9][a-z0-9.-]{1,62}$/.test(config.bucket)) throw new SpecError(`${VARS.bucket} is not a bucket name.`);
  if (config.password.length < 16) throw new SpecError(`${VARS.password} must have at least 16 characters.`);
  if (pingUrl && !/^https:[/]{2}[^ ]+$/.test(pingUrl)) throw new SpecError(`${PING} must be an https:// address.`);
  return { ...config, ...(pingUrl ? { pingUrl } : {}) };
}

// The configuration reaches rclone in the environment, so it is not in the job or in a file.
const OBSCURE = `export RCLONE_CONFIG_CRYPT_PASSWORD="$(printf %s "$BACKUP_PASSWORD" | rclone obscure -)"`;

export const DUMP_SCRIPT = `pg_dump -Fc -f /backup/canine.dump
pg_restore --list /backup/canine.dump > /dev/null
`;

export const UPLOAD_SCRIPT = `${OBSCURE}
name="canine-$(date -u +%Y%m%dT%H%M%SZ).dump"
rclone copyto /backup/canine.dump "crypt:$name"
# Read back and compared before any old copy is deleted.
rclone copyto "crypt:$name" /backup/check.dump
cmp /backup/canine.dump /backup/check.dump
rclone delete crypt: --include 'canine-*.dump' --min-age ${BACKUP.keepDays}d
echo "saved $name"
# Last, so that only a verified backup is reported. The address is not printed: it works as a key.
if [ -n "$BACKUP_PING_URL" ]; then
  rclone copyurl "$BACKUP_PING_URL" /backup/ping --retries 3 > /dev/null 2>&1 || echo "the backup is fine, but the monitor could not be told"
fi
`;

export const DOWNLOAD_SCRIPT = `${OBSCURE}
name="$BACKUP_NAME"
if [ "$name" = latest ]; then name="$(rclone lsf crypt: --files-only --include 'canine-*.dump' | sort | tail -n 1)"; fi
[ -n "$name" ] || { echo "there are no backups"; exit 1; }
rclone copyto "crypt:$name" /backup/canine.dump
[ -s /backup/canine.dump ] || { echo "backup $name not found"; exit 1; }
echo "downloaded $name"
`;

/** All or nothing: a failed restore leaves the database as it was. */
export const RESTORE_SCRIPT = `pg_restore --clean --if-exists --no-owner --exit-on-error --single-transaction -d "$PGDATABASE" /backup/canine.dump
`;

export function rcloneEnv(config: BackupConfig, cluster: string): Record<string, string> {
  return {
    RCLONE_CONFIG_STORE_TYPE: "s3",
    RCLONE_CONFIG_STORE_PROVIDER: "DigitalOcean",
    RCLONE_CONFIG_STORE_ENDPOINT: config.endpoint,
    RCLONE_CONFIG_STORE_ACCESS_KEY_ID: config.accessKey,
    RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY: config.secretKey,
    RCLONE_CONFIG_STORE_ACL: "private",
    // A key limited to one bucket may not create or inspect buckets.
    RCLONE_CONFIG_STORE_NO_CHECK_BUCKET: "true",
    RCLONE_CONFIG_CRYPT_TYPE: "crypt",
    RCLONE_CONFIG_CRYPT_REMOTE: `store:${config.bucket}/${cluster}`,
    // Names stay readable: they only hold the date.
    RCLONE_CONFIG_CRYPT_FILENAME_ENCRYPTION: "off",
    RCLONE_CONFIG_CRYPT_DIRECTORY_NAME_ENCRYPTION: "false",
    RCLONE_CONFIG_CRYPT_SUFFIX: "none",
    BACKUP_PASSWORD: config.password,
    BACKUP_PING_URL: config.pingUrl ?? "",
  };
}

const meta = (name: string) => ({ name, namespace: CANINE.dbNamespace, labels: { "app.kubernetes.io/name": name, "app.kubernetes.io/managed-by": "stardust" } });
// Functions, because canine.ts and this file import each other.
const pgEnv = () => [
  { name: "PGHOST", value: `canine-postgres.${CANINE.dbNamespace}.svc` },
  { name: "PGUSER", value: "postgres" },
  { name: "PGDATABASE", value: "canine_production" },
  { name: "PGPASSWORD", valueFrom: { secretKeyRef: { name: "canine-postgres", key: "password" } } },
];
const mount = { volumeMounts: [{ name: "backup", mountPath: "/backup" }] };
const postgres = (name: string, script: string): Obj => ({ name, image: CANINE.postgresImage, command: ["sh", "-ec", script], env: pgEnv(), ...mount });
const rclone = (name: string, script: string, env: Obj[] = []): Obj => ({ name, image: BACKUP.rcloneImage, command: ["sh", "-ec", script], envFrom: [{ secretRef: { name: BACKUP.name } }], env, ...mount });
const jobSpec = (name: string, first: Obj, second: Obj): Obj => ({
  backoffLimit: 1,
  activeDeadlineSeconds: 1800,
  template: {
    metadata: { labels: { "app.kubernetes.io/name": name } },
    spec: {
      restartPolicy: "Never", automountServiceAccountToken: false,
      initContainers: [first], containers: [second],
      volumes: [{ name: "backup", emptyDir: {} }],
    },
  },
});

export function backupManifests(config: BackupConfig, cluster: string): Obj[] {
  return [
    { apiVersion: "v1", kind: "Secret", metadata: meta(BACKUP.name), type: "Opaque", stringData: rcloneEnv(config, cluster) },
    {
      apiVersion: "batch/v1", kind: "CronJob", metadata: meta(BACKUP.name),
      spec: {
        schedule: BACKUP.schedule, timeZone: "Etc/UTC", concurrencyPolicy: "Forbid",
        successfulJobsHistoryLimit: 1, failedJobsHistoryLimit: 3,
        jobTemplate: { spec: jobSpec(BACKUP.name, postgres("dump", DUMP_SCRIPT), rclone("upload", UPLOAD_SCRIPT)) },
      },
    },
  ];
}

export function restoreManifest(backup: string): Obj {
  if (!/^(latest|canine-\d{8}T\d{6}Z\.dump)$/.test(backup)) throw new SpecError("--backup is 'latest' or a name such as canine-20261203T031500Z.dump.");
  return {
    apiVersion: "batch/v1", kind: "Job", metadata: meta(BACKUP.restoreName),
    spec: { ...jobSpec(BACKUP.restoreName, rclone("download", DOWNLOAD_SCRIPT, [{ name: "BACKUP_NAME", value: backup }]), postgres("restore", RESTORE_SCRIPT)), backoffLimit: 0 },
  };
}

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inDb = () => ["-n", CANINE.dbNamespace];

/** Waits for a job to end, whichever way, and returns the output of its containers. */
async function finish(run: Kubectl, name: string, sleep: Sleep): Promise<string> {
  for (let i = 0; i < 400; i++) {
    const job = JSON.parse(await run(["get", "job", name, ...inDb(), "-o", "json"])) as { status?: { conditions?: { type: string; status: string }[] } };
    const ended = (type: string) => job.status?.conditions?.some((c) => c.type === type && c.status === "True");
    if (ended("Complete") || ended("Failed")) {
      const output = await run(["logs", `job/${name}`, ...inDb(), "--all-containers", "--tail=20"]).catch(() => "");
      if (ended("Failed")) throw new SpecError(`${name} failed:\n${output.trim()}`);
      return output.trim();
    }
    await sleep(5_000);
  }
  throw new SpecError(`${name} did not end in time.`);
}

async function requireBackups(run: Kubectl): Promise<void> {
  if (!(await run(["get", "cronjob", BACKUP.name, ...inDb(), "--ignore-not-found", "-o", "name"])).trim()) {
    throw new SpecError("Backups are not set up in this cluster. Set the STARDUST_BACKUP_ variables and run canine again.");
  }
}

export async function backupNow(run: Kubectl, sleep: Sleep = realSleep, now = Date.now): Promise<string> {
  await requireBackups(run);
  const name = `${BACKUP.name}-manual-${now()}`;
  await run(["create", "job", name, `--from=cronjob/${BACKUP.name}`, ...inDb()]);
  return finish(run, name, sleep);
}

/** Replaces Canine's database with a backup. Canine is stopped meanwhile, and started again even if it fails. */
export async function restoreBackup(backup: string, run: Kubectl, sleep: Sleep = realSleep): Promise<string> {
  const manifest = restoreManifest(backup);
  await requireBackups(run);
  const scale = (n: number) => run(["scale", "deployment", "canine", "canine-worker", "-n", CANINE.namespace, `--replicas=${n}`]);
  await run(["delete", "job", BACKUP.restoreName, ...inDb(), "--ignore-not-found", "--wait=true"]);
  // So that a scheduled backup does not save a half-restored database.
  await run(["patch", "cronjob", BACKUP.name, ...inDb(), "-p", '{"spec":{"suspend":true}}']);
  try {
    await scale(0);
    await run(["wait", "--for=delete", "pod", "-l", "app.kubernetes.io/name in (canine,canine-worker)", "-n", CANINE.namespace, "--timeout=3m"]);
    await run(["apply", "-f", "-"], JSON.stringify(manifest));
    return await finish(run, BACKUP.restoreName, sleep);
  } finally {
    await scale(1);
    await run(["patch", "cronjob", BACKUP.name, ...inDb(), "-p", '{"spec":{"suspend":false}}']);
  }
}
