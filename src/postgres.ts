import { createHash, scryptSync, X509Certificate } from "node:crypto";
import { postgresSlowParameters } from "./slow-queries.js";
import type { BackupConfig } from "./backup.js";
import { INGRESS, type Kubectl } from "./ingress.js";
import { listFolders } from "./s3.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * PostgreSQL databases with replicas and continuous backups, through
 * CloudNativePG and its Barman Cloud plugin.
 *
 * The plugin does not encrypt by itself. Every request carries a key of ours
 * (SSE-C): the storage encrypts with it and does not keep it, so the key to the
 * bucket alone does not read the backups. It comes from the backup password.
 */

type Obj = Record<string, unknown>;
type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const POSTGRES = {
  namespace: "databases",
  operatorNamespace: "cnpg-system",
  plugin: "barman-cloud.cloudnative-pg.io",
  store: "backups",
  image: "ghcr.io/cloudnative-pg/postgresql:18.7-standard-trixie@sha256:642f8994614f9cd395c59d29092d2c4b6e8d36694b27c76f16a3a5fecfb0343d",
  keepDays: 30,
  /** Six fields: the first one is seconds. */
  schedule: "0 45 3 * * *",
  usdPerGib: 0.1,
  /**
   * Longest a change waits to reach the bucket: what a replica in another cluster
   * lags at most, and what is lost if the cluster is lost. A quiet minute uploads
   * an almost empty chunk, which compresses to little.
   */
  archiveSeconds: 60,
};

interface Release {
  url: string;
  sha256: string;
  images: Record<string, string>;
  /** Image named in a secret, in base64, which the plugin puts next to each database. */
  sidecar?: { image: string; digest: string };
}

/** Published manifests, checked against the digest seen when they were reviewed, with their images pinned. */
export const RELEASES: { operator: Release; plugin: Release } = {
  operator: {
    url: "https://github.com/cloudnative-pg/cloudnative-pg/releases/download/v1.30.2/cnpg-1.30.2.yaml",
    sha256: "ea4cc355b394e10661d30c6b409cefb19029dd973bccb76b1ed8c789985bc68c",
    images: { "ghcr.io/cloudnative-pg/cloudnative-pg:1.30.2": "sha256:f96f6be3d81ec93819b443c665c575c609342fca840df90d4d87dae314a5b913" },
  },
  plugin: {
    url: "https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/v0.16.0/manifest.yaml",
    sha256: "aee614683892dd4b44ff9f7afaca55254f1c28de17abbaa0552bf2e1228f7155",
    images: { "ghcr.io/cloudnative-pg/plugin-barman-cloud:v0.16.0": "sha256:6404a416718bd7aad943c67a25a7bb20d0558b43edfeab0bf167f013ca435882" },
    sidecar: { image: "ghcr.io/cloudnative-pg/plugin-barman-cloud-sidecar:v0.16.0", digest: "sha256:c669259e20ed1e11fad821f735c396c19d929985aa05b9544b13ecc8b5a386d0" },
  },
};

/** The manifest with every image pinned by digest; refuses one that is not the reviewed one. */
export function pinRelease(release: Release, text: string): string {
  const digest = createHash("sha256").update(text).digest("hex");
  if (digest !== release.sha256) throw new SpecError(`${release.url} is not the file that was reviewed (sha256 ${digest}). Nothing was installed from it.`);
  let out = text;
  for (const [image, id] of Object.entries(release.images)) {
    if (!out.includes(`image: ${image}\n`)) throw new SpecError(`${release.url} does not use ${image}.`);
    // The operator also gets its own name as a value, to copy itself into the databases.
    out = out.replaceAll(`image: ${image}\n`, `image: ${image}@${id}\n`).replaceAll(`value: ${image}\n`, `value: ${image}@${id}\n`);
  }
  if (release.sidecar) {
    const { image, digest: id } = release.sidecar;
    const block = /SIDECAR_IMAGE: \|\n((?: {4}\S+\n)+)/.exec(out);
    if (!block || Buffer.from(block[1]!.replace(/\s/g, ""), "base64").toString() !== image) throw new SpecError(`${release.url} does not use ${image}.`);
    out = out.replace(block[0], `SIDECAR_IMAGE: ${Buffer.from(`${image}@${id}`).toString("base64")}\n`);
  }
  return out;
}

/** Slow on purpose, and always the same: the backups must be readable from another cluster with only the password. */
export const encryptionKey = (password: string): string =>
  scryptSync(password, "stardust/postgres/v1", 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString("base64");

const { namespace } = POSTGRES;
const labels = { "app.kubernetes.io/managed-by": "stardust" };
const meta = (name: string) => ({ name, namespace, labels });

/** Where a copied certificate says when it expires, in seconds since 1970: the monitor reads it without openssl. */
export const CERT_EXPIRES = "stardust.dev/expires";

function expiry(pem64: string | undefined): Record<string, string> | undefined {
  if (!pem64) return undefined;
  try {
    return { [CERT_EXPIRES]: String(Math.floor(Date.parse(new X509Certificate(Buffer.from(pem64, "base64")).validTo) / 1000)) };
  } catch {
    return undefined;
  }
}
const inDb = ["-n", namespace];
const SECRET = "stardust-backups";
const CLUSTERS = "clusters.postgresql.cnpg.io";
const BACKUPS = "backups.postgresql.cnpg.io";

/** In its own folder, so other backups can share the bucket. */
const folder = (cluster: string) => `postgres/${cluster}`;

export function storeManifest(name: string, config: BackupConfig, cluster: string, keep: boolean): Obj {
  const key = (k: string) => ({ name: SECRET, key: k });
  return {
    apiVersion: "barmancloud.cnpg.io/v1", kind: "ObjectStore", metadata: meta(name),
    spec: {
      // Only where this cluster writes: nothing of another cluster is ever deleted.
      ...(keep ? { retentionPolicy: `${POSTGRES.keepDays}d` } : {}),
      configuration: {
        destinationPath: `s3://${config.bucket}/${folder(cluster)}`,
        endpointURL: `https://${config.endpoint}`,
        s3Credentials: { accessKeyId: key("access-key"), secretAccessKey: key("secret-key"), sseCustomerKey: key("sse-key") },
        wal: { compression: "gzip" },
        data: { compression: "gzip" },
      },
      instanceSidecarConfiguration: {
        // Checksums that S3-compatible storage does not always accept.
        env: [
          { name: "AWS_REQUEST_CHECKSUM_CALCULATION", value: "when_required" }, { name: "AWS_RESPONSE_CHECKSUM_VALIDATION", value: "when_required" },
          ...(config.region ? [{ name: "AWS_DEFAULT_REGION", value: config.region }] : []),
        ],
      },
    },
  };
}

export function baseManifests(config: BackupConfig, cluster: string): Obj[] {
  return [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { ...labels, "pod-security.kubernetes.io/enforce": "baseline" } } },
    {
      apiVersion: "v1", kind: "Secret", metadata: meta(SECRET), type: "Opaque",
      stringData: { "access-key": config.accessKey, "secret-key": config.secretKey, "sse-key": encryptionKey(config.password) },
    },
    storeManifest(POSTGRES.store, config, cluster, true),
  ];
}

export interface Database {
  name: string;
  /** GiB of each instance. */
  size: number;
  instances: number;
  /** Statements slower than this many seconds go to its logs (log_min_duration_statement, slow-queries.ts). */
  slowQueries?: number;
}

export interface RestorePoint {
  /** Folder of the backups it comes from. */
  archive: string;
  store: string;
  /** Undefined means up to the last change saved. */
  at?: string;
  /** Keeps applying the changes saved there, read-only, until it is promoted. */
  follow?: boolean;
  /** Also receives each change straight from the other cluster, as it happens. */
  stream?: Stream;
}

/** A direct connection to the database of another cluster, besides its backups. */
export interface Stream {
  /** Public addresses of the nodes of the other cluster; the first that answers is used. */
  hosts: string[];
  port: number;
  /** How this replica names itself there: the other database waits for it by this name. */
  applicationName: string;
  /** Secrets here with the other cluster's certificate authority, and its certificate for replication. */
  caSecret: string;
  certSecret: string;
  /** The credentials of the other database's app user, here: promoted, it keeps that password. */
  appSecret?: string;
}

export function checkDatabase(spec: Spec, db: Database): void {
  if (!/^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/.test(db.name)) throw new SpecError("--name is up to 32 lowercase letters, digits and hyphens, starting with a letter.");
  if (!Number.isInteger(db.size) || db.size < 1 || db.size > 16384) throw new SpecError("--size is a whole number of GiB, at least 1.");
  if (!Number.isInteger(db.instances) || db.instances < 1 || db.instances > 5) throw new SpecError("--instances is between 1 and 5.");
  const nodes = spec.pools.reduce((n, p) => n + p.count, 0);
  if (db.instances > nodes) throw new SpecError(`--instances ${db.instances} needs as many nodes outside the control plane, and there are ${nodes}: each instance runs on its own.`);
}

/**
 * The instances of a database that exists follow the spec, so a database made with one can get the
 * second a standby cluster asks for. Its disk does not follow it: a disk only grows, and by hand.
 */
export async function scaleDatabase(spec: Spec, db: Database, run: Kubectl, opts: { log?: (message: string) => void } = {}): Promise<string> {
  const read = async (field: string) => (await run(["get", CLUSTERS, db.name, ...inDb, "--ignore-not-found", "-o", `jsonpath={${field}}`])).trim();
  const now = Number(await read(".spec.instances"));
  if (!now || now === db.instances) return `PostgreSQL '${db.name}': already there.`;
  checkDatabase(spec, db);
  const follower = await read(".spec.postgresql.synchronous.standbyNamesPre[0]");
  if (db.instances < 2 && follower) throw new SpecError(`PostgreSQL '${db.name}' is followed by a standby cluster (${follower}), which needs it with 2 instances. It stays at ${now}; give it 2 or more in the spec.`);
  opts.log?.(`Giving PostgreSQL '${db.name}' ${db.instances} instance(s), from ${now}`);
  // As databaseManifests: a budget and the autoscaler's leave only when another instance can take over.
  const many = db.instances > 1;
  const patch = { spec: { instances: db.instances, enablePDB: many, inheritedMetadata: many ? { annotations: { "cluster-autoscaler.kubernetes.io/safe-to-evict": "true" } } : null } };
  await run(["patch", CLUSTERS, db.name, ...inDb, "--type=merge", "-p", JSON.stringify(patch)]);
  await run(["wait", `${CLUSTERS}/${db.name}`, ...inDb, "--for=condition=Ready", "--timeout=30m"]);
  return `PostgreSQL '${db.name}': now ${db.instances} instance(s); it had ${now}.`;
}

const STAMP = /-\d{8}t\d{6}z$/;
const stamp = (at: Date): string => at.toISOString().slice(0, 19).replace(/[-:]/g, "").toLowerCase();

/** A folder of its own for each database ever created, so one never continues, or overwrites, the backups of another. */
export const archiveName = (name: string, now: Date): string => `${name}-${stamp(now)}z`;

export function databaseManifests(db: Database, archive: string, restore?: RestorePoint): Obj[] {
  const plugin = (store: string, serverName: string) => ({ name: POSTGRES.plugin, parameters: { barmanObjectName: store, serverName } });
  return [
    {
      apiVersion: "postgresql.cnpg.io/v1", kind: "Cluster", metadata: meta(db.name),
      spec: {
        imageName: POSTGRES.image, instances: db.instances,
        storage: { size: `${db.size}Gi`, storageClass: "stardust" },
        // On the same node a second instance would be of little use.
        affinity: { enablePodAntiAffinity: true, podAntiAffinityType: "required", topologyKey: "kubernetes.io/hostname" },
        // With one instance, a budget would keep its node from ever being drained.
        enablePDB: db.instances > 1,
        // The autoscaler keeps forever the nodes of pods it does not know how to move. With one instance, moving is an outage.
        ...(db.instances > 1 ? { inheritedMetadata: { annotations: { "cluster-autoscaler.kubernetes.io/safe-to-evict": "true" } } } : {}),
        resources: { requests: { cpu: "100m", memory: "512Mi" }, limits: { memory: "1Gi" } },
        postgresql: { parameters: { archive_timeout: `${POSTGRES.archiveSeconds}s`, ...postgresSlowParameters(db.slowQueries) } },
        plugins: [{ ...plugin(POSTGRES.store, archive), isWALArchiver: true }],
        ...(restore
          ? {
              bootstrap: {
                recovery: {
                  source: "source", database: "app", owner: "app",
                  ...(restore.at ? { recoveryTarget: { targetTime: restore.at } } : {}),
                  // Its own secret otherwise, with another password: the apps would need a change on promotion.
                  ...(restore.stream?.appSecret ? { secret: { name: restore.stream.appSecret } } : {}),
                },
              },
              externalClusters: [{
                name: "source", plugin: plugin(restore.store, restore.archive),
                // Each change as it happens; when the connection fails, from the bucket again.
                ...(restore.stream ? streamSource(restore.stream) : {}),
              }],
              // Without a stream it reads the changes from the bucket: nothing connects to the other cluster.
              ...(restore.follow ? { replica: { enabled: true, source: "source" } } : {}),
            }
          : { bootstrap: { initdb: { database: "app", owner: "app" } } }),
      },
    },
    {
      apiVersion: "postgresql.cnpg.io/v1", kind: "ScheduledBackup", metadata: meta(`${db.name}-daily`),
      spec: {
        schedule: POSTGRES.schedule, cluster: { name: db.name }, method: "plugin", pluginConfiguration: { name: POSTGRES.plugin }, backupOwnerReference: "cluster",
        // The copy of a replica ends with the next change of the database it follows, which may take long: nobody waits for it.
        ...(restore?.follow ? { immediate: true } : {}),
      },
    },
  ];
}

function streamSource(stream: Stream): Obj {
  return {
    connectionParameters: {
      host: stream.hosts.join(","), port: String(stream.port), user: "streaming_replica", dbname: "postgres",
      // The other cluster's own authority signs its server certificate; its names are those of its services, not these addresses.
      sslmode: "verify-ca", application_name: stream.applicationName, connect_timeout: "10",
    },
    sslRootCert: { name: stream.caSecret, key: "ca.crt" },
    sslCert: { name: stream.certSecret, key: "tls.crt" },
    sslKey: { name: stream.certSecret, key: "tls.key" },
  };
}

export interface Options {
  log?: (message: string) => void;
  sleep?: Sleep;
  now?: () => Date;
  request?: typeof fetch;
}

const apply = (run: Kubectl, items: Obj[]) => run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));

/** Whether PostgreSQL is installed whole: its backup plugin runs and its secret is there. */
export async function postgresInstalled(run: Kubectl): Promise<boolean> {
  // Its secret is applied last: an install cut short after the plugin has no namespace for the databases yet.
  const plugin = (await run(["get", "deployment", "barman-cloud", "-n", POSTGRES.operatorNamespace, "--ignore-not-found", "-o", "name"])).trim();
  return !!plugin && !!(await run(["get", "secret", SECRET, ...inDb, "--ignore-not-found", "-o", "name"])).trim();
}

/** Installs PostgreSQL unless its backup plugin already runs: for a standby. */
export async function ensurePostgres(spec: Spec, config: BackupConfig, run: Kubectl, log: (message: string) => void): Promise<void> {
  if (await postgresInstalled(run)) return;
  log("Installing PostgreSQL");
  await installPostgres(spec, config, run, { log });
}

/** Installing PostgreSQL, in the three parts apply runs as steps. Each waits until what it installs is ready. */
export interface PostgresParts {
  certManager: () => Promise<void>;
  operator: () => Promise<void>;
  /** The backups plugin, then what the databases share. */
  plugin: () => Promise<void>;
}

export async function installPostgres(spec: Spec, config: BackupConfig, run: Kubectl, opts: Options = {}): Promise<string> {
  const parts = await preparePostgres(spec, config, run, opts);
  await parts.certManager();
  await parts.operator();
  await parts.plugin();
  return "PostgreSQL is ready. Its databases are the ones of the platform section of the spec.";
}

/** Checks what would stop the install and downloads its manifests, before anything changes. */
export async function preparePostgres(spec: Spec, config: BackupConfig, run: Kubectl, opts: Options & { disksComing?: boolean } = {}): Promise<PostgresParts> {
  const { log = () => {}, sleep = realSleep, request = fetch } = opts;
  // In apply the disks are a step of their own, which the databases wait for; cert-manager and the operator need none.
  if (!opts.disksComing && !(await run(["get", "storageclass", "stardust", "--ignore-not-found", "-o", "name"])).trim()) throw new SpecError("The databases need disks: add storage to the platform section of the spec and run platform.");
  // With another password, the databases that exist could not read their own backups.
  const old = (await run(["get", "secret", SECRET, ...inDb, "--ignore-not-found", "-o", "jsonpath={.data.sse-key}"])).trim();
  if (old && Buffer.from(old, "base64").toString() !== encryptionKey(config.password)) throw new SpecError("STARDUST_BACKUP_PASSWORD is not the one the databases of this cluster are backed up with. Nothing was changed.");
  const manifests: string[] = [];
  for (const release of [RELEASES.operator, RELEASES.plugin]) {
    const res = await request(release.url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new SpecError(`${release.url} answered HTTP ${res.status}.`);
    manifests.push(pinRelease(release, await res.text()));
  }
  const ready = (ns: string, name: string) => run(["rollout", "status", `deployment/${name}`, "-n", ns, "--timeout=5m"]);
  // Its definitions are too large for a normal apply.
  const applyText = (text: string) => run(["apply", "--server-side", "--force-conflicts", "-f", "-"], text);
  return {
    certManager: async () => {
      if (!(await run(["get", "deployment", "cert-manager-webhook", "-n", "cert-manager", "--ignore-not-found", "-o", "name"])).trim()) {
        log("Installing cert-manager");
        await run(["apply", "-f", INGRESS.certManager]);
      }
      await ready("cert-manager", "cert-manager-webhook");
    },
    operator: async () => {
      log("Installing CloudNativePG");
      await applyText(manifests[0]!);
      await ready(POSTGRES.operatorNamespace, "cnpg-controller-manager");
    },
    plugin: async () => {
      log("Installing the backups plugin");
      // cert-manager takes a moment to trust its own certificate.
      for (let attempt = 1; ; attempt++) {
        try {
          await applyText(manifests[1]!);
          break;
        } catch (err) {
          if (attempt === 12) throw err;
          await sleep(5_000);
        }
      }
      await ready(POSTGRES.operatorNamespace, "barman-cloud");
      await apply(run, baseManifests(config, spec.name));
    },
  };
}

/** `other` names the cluster when it is not the one of the command: the main cluster a copy follows. */
async function requireInstalled(run: Kubectl, other?: string): Promise<void> {
  if ((await run(["get", "deployment", "barman-cloud", "-n", POSTGRES.operatorNamespace, "--ignore-not-found", "-o", "name"])).trim()) return;
  // Seen on 2026-12-07: a standby applied while its main cluster was still being created was told "this cluster".
  throw new SpecError(other
    ? `PostgreSQL is not installed in cluster '${other}', the one to follow. Wait until its apply has ended, or apply it, and try again.`
    : "PostgreSQL is not installed in this cluster: add the database to the platform section of the spec and run platform.");
}

const exists = async (run: Kubectl, name: string) => (await run(["get", CLUSTERS, name, ...inDb, "--ignore-not-found", "-o", "name"])).trim() !== "";

/**
 * Saves the first full copy of a database that has none, and says so. Seen on
 * 2026-12-08: an apply cut off after the database was created and before its
 * copy left it running with nothing to recover from, and the next run only said
 * it was already there.
 */
export async function ensureBackedUp(name: string, run: Kubectl, opts: Options = {}): Promise<string[]> {
  const raw = await run(["get", BACKUPS, ...inDb, "-o", "json"]);
  // SAFETY: the JSON of `kubectl get` of a list; anything else counts as no copies.
  const items = (raw.trim() ? (JSON.parse(raw) as { items?: { spec?: { cluster?: { name?: string } }; status?: { phase?: string } }[] }).items : undefined) ?? [];
  if (items.some((b) => b.spec?.cluster?.name === name && b.status?.phase === "completed")) return [];
  opts.log?.(`Saving the first full copy of '${name}', which had none`);
  await backupDatabase(name, run, opts);
  return [`PostgreSQL '${name}': it had no full copy to recover from; saved one now.`];
}

/** A full copy now. The changes after it are saved continuously. */
export async function backupDatabase(name: string, run: Kubectl, opts: Options = {}): Promise<string> {
  const { sleep = realSleep, now = () => new Date() } = opts;
  await requireInstalled(run);
  if (!(await exists(run, name))) throw new SpecError(`There is no database '${name}'.`);
  const backup = archiveName(name, now());
  await apply(run, [{
    apiVersion: "postgresql.cnpg.io/v1", kind: "Backup", metadata: meta(backup),
    spec: { cluster: { name }, method: "plugin", pluginConfiguration: { name: POSTGRES.plugin } },
  }]);
  for (let i = 0; i < 360; i++) {
    const { status } = JSON.parse(await run(["get", BACKUPS, backup, ...inDb, "-o", "json"])) as { status?: { phase?: string; error?: string } };
    if (status?.phase === "completed") return `Saved a full copy of '${name}' (${backup}) in its archive, with the changes since. The archive, not each copy, is what the list of backups shows: a restore from it reaches any moment after its first copy.`;
    if (status?.phase === "failed" || status?.phase === "invalid backup definition") throw new SpecError(`The backup of '${name}' failed: ${status.error ?? "no reason given"}`);
    await sleep(5_000);
  }
  throw new SpecError(`The backup of '${name}' did not end in time; see kubectl -n ${namespace} get ${BACKUPS} ${backup}.`);
}

async function create(db: Database, run: Kubectl, opts: Options, restore?: RestorePoint): Promise<string> {
  const { log = () => {}, now = () => new Date() } = opts;
  if (await exists(run, db.name)) throw new SpecError(`There is already a database '${db.name}'. Nothing was changed.`);
  await apply(run, databaseManifests(db, archiveName(db.name, now()), restore));
  log(restore ? "Recovering the data" : "Creating the database");
  await waitReady(db.name, run);
  if (restore?.follow) {
    return [
      `Database '${db.name}' is running as a replica of '${restore.archive}'. It cannot be written to.`,
      `It applies each change once the other cluster saves it, up to ${POSTGRES.archiveSeconds / 60} minute(s) later.`,
      "To make it the main one, when the other is lost: failover, which promotes every database of this cluster.",
    ].join("\n");
  }
  // Until there is a first full copy nothing can be recovered.
  log("Saving the first full copy");
  await backupDatabase(db.name, run, opts);
  return [
    `Database '${db.name}' is running and backed up.`,
    "Its address, with the password:",
    `  kubectl -n ${namespace} get secret ${db.name}-app -o jsonpath='{.data.uri}' | base64 -d`,
    "It only works inside the cluster. Give it to an app in its secret <app>-env, as DATABASE_URL (see docs/apps.md).",
  ].join("\n");
}

/**
 * Until the database is ready, for up to 30 minutes. A restore that cannot end
 * makes CloudNativePG try again and again, then give up: that is said at once,
 * with why, instead of waiting out the 30 minutes (seen on 2026-12-08).
 */
async function waitReady(name: string, run: Kubectl): Promise<void> {
  for (let minute = 0; minute < 30; minute++) {
    const ready = await run(["wait", `${CLUSTERS}/${name}`, ...inDb, "--for=condition=Ready", "--timeout=60s"]).then(() => true, () => false);
    if (ready) return;
    const [phase = "", reason = ""] = (await run(["get", CLUSTERS, name, ...inDb, "-o", "jsonpath={.status.phase}|{.status.phaseReason}"])).split("|");
    if (/unrecoverable/i.test(phase)) {
      throw new SpecError([
        `PostgreSQL '${name}' could not be created: ${phase}. ${reason}`.trim(),
        `Its log says why: kubectl -n ${namespace} logs -l cnpg.io/cluster=${name} --all-containers --tail=50 (a restore that says "WAL ends before end of online backup" lacks the last WAL file in the bucket).`,
        `Delete it (kubectl -n ${namespace} delete ${CLUSTERS} ${name}) before trying again.`,
      ].join("\n"));
    }
  }
  throw new SpecError(`PostgreSQL '${name}' was not ready in 30 minutes; see kubectl -n ${namespace} get ${CLUSTERS} ${name}.`);
}

export async function createDatabase(spec: Spec, db: Database, run: Kubectl, opts: Options = {}): Promise<string> {
  checkDatabase(spec, db);
  await requireInstalled(run);
  return create(db, run, opts);
}

/** Every database ever backed up by a cluster, and when it was created: "app-20261203t221500z". */
export async function listArchives(config: BackupConfig, cluster: string, opts: Options = {}): Promise<string[]> {
  if (!/^[a-z0-9-]{1,63}$/.test(cluster)) throw new SpecError("--from-cluster is the name of a cluster.");
  return (await listFolders(config, `${folder(cluster)}/`, opts.request)).filter((f) => STAMP.test(f)).sort();
}

/** With a time zone, or the moment would depend on the computer it is written on. */
export function checkMoment(at: string | undefined, now: Date): string | undefined {
  if (at === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(at) || Number.isNaN(Date.parse(at))) throw new SpecError("--at is a moment with its time zone, such as 2026-12-03T15:30:00Z or 2026-12-03T09:30:00-06:00.");
  if (Date.parse(at) > now.getTime()) throw new SpecError("--at is in the future.");
  return new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export interface RestoreRequest extends Database {
  /** A database, or one of its archives. */
  from: string;
  fromCluster?: string;
  at?: string;
}

/** Creates another database with the data of one that was backed up. Never writes over it. */
export async function restoreDatabase(spec: Spec, config: BackupConfig, req: RestoreRequest, run: Kubectl, opts: Options = {}, follow = false, stream?: Stream): Promise<string> {
  const { now = () => new Date(), log = () => {} } = opts;
  checkDatabase(spec, req);
  const at = checkMoment(req.at, now());
  const cluster = req.fromCluster ?? spec.name;
  await requireInstalled(run);
  if (await exists(run, req.name)) throw new SpecError(`There is already a database '${req.name}'. Nothing was changed.`);
  const all = await listArchives(config, cluster, opts);
  const same = all.filter((a) => a === req.from || a.replace(STAMP, "") === req.from);
  // The newest that already existed at that moment.
  const archive = same.filter((a) => a === req.from || !at || a.slice(-16, -1) <= stamp(new Date(at))).at(-1);
  if (!archive) throw new SpecError(`There are no backups of '${req.from}'${at && same.length ? ` from before ${at}` : ""} in cluster '${cluster}'. There are: ${all.join(", ") || "none"}.`);
  log(`${follow ? "Following" : "Recovering from"} '${archive}' of cluster '${cluster}'${at ? ` at ${at}` : ""}`);
  let store = POSTGRES.store;
  if (cluster !== spec.name) {
    store = `from-${cluster}`.slice(0, 63);
    await apply(run, [storeManifest(store, config, cluster, false)]);
  }
  const { name, size, instances } = req;
  return create({ name, size, instances }, run, opts, { archive, store, at, follow, ...(stream ? { stream } : {}) });
}

/**
 * Closes the database's current WAL file and waits until the bucket has it,
 * so that everything written until now can be recovered from there. Needed
 * after a backup of a database nobody writes to: the backup is taken from a
 * replica, and the WAL that ends it stays in a file of the primary that
 * PostgreSQL does not close on its own (archive_timeout does not count it as
 * activity), so a restore never ends ("WAL ends before end of online backup",
 * seen on 2026-12-08).
 */
export async function archiveNow(name: string, run: Kubectl, opts: Options = {}): Promise<string> {
  const { sleep = realSleep } = opts;
  const primary = (await run(["get", CLUSTERS, name, ...inDb, "-o", "jsonpath={.status.currentPrimary}"])).trim();
  const sql = (query: string) => run(["exec", primary, ...inDb, "-c", "postgres", "--", "psql", "-U", "postgres", "-tAc", query]).then((out) => out.trim());
  // The file that ends right before where it stands now: the one just closed, or, with nothing written since the last switch, the one before.
  const file = await sql("select pg_walfile_name(pg_switch_wal() - 1)");
  for (let i = 0; i < 60; i++) {
    // Names of the same timeline sort as their order.
    if ((await sql("select coalesce(last_archived_wal, '') from pg_stat_archiver")) >= file) return file;
    await sleep(5_000);
  }
  throw new SpecError(`The WAL file ${file} of '${name}' did not reach the bucket in 5 minutes; see kubectl -n ${namespace} get ${CLUSTERS} ${name} (its ContinuousArchiving condition).`);
}

/**
 * Makes a replica the main database. There is no way back: from here on it
 * and the one it followed are two different databases.
 */
export async function promoteDatabase(name: string, run: Kubectl, opts: Options = {}): Promise<string> {
  const { log = () => {}, sleep = realSleep } = opts;
  await requireInstalled(run);
  if (!(await exists(run, name))) throw new SpecError(`There is no database '${name}'.`);
  const field = async (path: string) => (await run(["get", CLUSTERS, name, ...inDb, "-o", `jsonpath={${path}}`])).trim();
  if ((await field(".spec.replica.enabled")) !== "true") throw new SpecError(`Database '${name}' is not a replica: it already accepts writes. Nothing was changed.`);
  log("Applying the last changes saved and promoting");
  await run(["patch", CLUSTERS, name, ...inDb, "--type=merge", "-p", JSON.stringify({ spec: { replica: { enabled: false } } })]);
  for (let i = 0; ; i++) {
    // The instance restarts on the way, and refuses the question meanwhile.
    const following = await field(".status.currentPrimary")
      .then((pod) => run(["exec", pod, ...inDb, "-c", "postgres", "--", "psql", "-U", "postgres", "-tAc", "select pg_is_in_recovery()"]))
      .catch(() => "t");
    if (following.trim() === "f") break;
    if (i === 120) throw new SpecError(`Database '${name}' did not start accepting writes in time; see kubectl -n ${namespace} get ${CLUSTERS} ${name}.`);
    await sleep(5_000);
  }
  // Its copy as a replica may not have ended, and without a full copy nothing can be recovered.
  log("Saving a full copy");
  // Found on DigitalOcean: right after promoting, the instances restart, and a copy then fails to connect.
  await run(["wait", `${CLUSTERS}/${name}`, ...inDb, "--for=condition=Ready", "--timeout=10m"]);
  for (let attempt = 1; ; attempt++) {
    try {
      await backupDatabase(name, run, opts);
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      log("The copy failed; trying again");
      await sleep(30_000);
    }
  }
  // A replica in sync was given the other database's credentials (syncReplica).
  const same = (await field(".spec.bootstrap.recovery.secret.name")) !== "";
  return [
    `Database '${name}' now accepts writes, and is backed up on its own.`,
    same
      ? "Its user and password are those of the database it followed, so the apps of this cluster need no change. Its address:"
      : "Its address, with the password, which is not the one of the database it followed:",
    `  kubectl -n ${namespace} get secret ${name}-app -o jsonpath='{.data.uri}' | base64 -d`,
    "The database it followed must not be written to again: what it gets from now on is not here.",
    "If its cluster comes back, that database must be copied again from this one: apply does it there, once told to replace its databases.",
  ].join("\n");
}

// ---- Synchronous replica in another cluster ---------------------------------

export const SYNC = {
  /** Where the main database answers the replica, on every node of its cluster. */
  port: 30432,
  /** How long the main database is given to see the replica caught up. */
  waitSeconds: 600,
};

/** How a replica names itself to the database it follows: unique across both clusters. */
export const peerName = (cluster: string, db: string): string => `${cluster}-${db}`;

/** The cluster that has the main database, seen from the one that follows it. */
export interface Peer {
  spec: Spec;
  run: Kubectl;
  /** Public addresses of its nodes. */
  addresses: string[];
  /** As last applied: the firewall that is really there, not the one in the file. */
  applied: Spec;
}

/**
 * What the main database gets: a fixed port on every node, and the list of who
 * must have each change before a commit is confirmed. The replica of the other
 * cluster goes first; when it is not connected and caught up, PostgreSQL takes
 * the next one, a replica of its own cluster, so writes do not stop for it.
 */
export function sourcePatch(db: string, standby: string): Obj {
  return {
    spec: {
      managed: {
        services: {
          additional: [{
            selectorType: "rw",
            serviceTemplate: {
              metadata: { name: `${db}-peer`, labels },
              spec: { type: "NodePort", ports: [{ name: "postgres", protocol: "TCP", port: 5432, targetPort: 5432, nodePort: SYNC.port }] },
            },
          }],
        },
      },
      postgresql: { synchronous: { method: "first", number: 1, standbyNamesPre: [standby] } },
    },
  };
}

const ipv4 = (text: string): number => text.split(".").reduce((n, part) => n * 256 + Number(part), 0);

/** Addresses that no rule of `inbound` for the port lets in. */
export function notAllowed(applied: Spec, port: number, addresses: string[]): string[] {
  const cidrs = (applied.inbound ?? []).filter((r) => r.port === port).flatMap((r) => r.from);
  return addresses.filter((ip) => !cidrs.some((cidr) => {
    const [base, bits] = cidr.split("/");
    const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
    return ((ipv4(ip) & mask) >>> 0) === ((ipv4(base!) & mask) >>> 0);
  }));
}

/**
 * Refuses, before anything changes, when the firewall of the cluster that has
 * the database does not let this cluster's nodes reach its port, and says how
 * to open it: a cluster of a pair does it by itself on its next plan (pair.ts),
 * any other needs the lines in its spec.
 */
export function requireOpen(peer: Pick<Peer, "spec" | "applied">, port: number, note: string, ownAddresses: string[]): void {
  const missing = notAllowed(peer.applied, port, ownAddresses);
  if (!missing.length) return;
  const said = `The firewall of cluster '${peer.spec.name}' does not let ${missing.join(", ")} reach port ${port}.`;
  if (peer.spec.pair) {
    throw new SpecError([
      `${said} As one of a pair, '${peer.spec.name}' opens it to this cluster's nodes by itself:`,
      `run plan and apply of '${peer.spec.name}' again (they change only its firewall, and it keeps running), then plan and apply of this cluster. Nothing was changed.`,
    ].join("\n"));
  }
  throw new SpecError([
    `${said} In its spec, have:`,
    "inbound:",
    `  - port: ${port}`,
    `    note: ${note}`,
    `    from: [${ownAddresses.map((ip) => `"${ip}/32"`).join(", ")}]`,
    "Then change that cluster, which keeps running (rollout_plan and rollout_run, or rollout on the command line), and run this again. Nothing was changed.",
  ].join("\n"));
}

/**
 * The app user's secret of the other database, for this one: the same user and
 * password, and the addresses of this database. The apps here use it as they
 * are, before and after a promotion.
 */
export function appCredentials(source: { type?: string; data?: Record<string, string> }, from: string, name: string): Obj {
  const data = source.data ?? {};
  if (!data.username || !data.password) throw new SpecError(`Secret ${from}-app of the other cluster has no username or password.`);
  // tienda-rw.databases, tienda-r..., in the uris and the host: this database's services instead.
  const services = new RegExp(`\\b${from}-(rw|ro|r)\\b`, "g");
  const local = (value: string) => Buffer.from(Buffer.from(value, "base64").toString().replace(services, `${name}-$1`)).toString("base64");
  return {
    apiVersion: "v1", kind: "Secret", metadata: meta(`${name}-app`), type: source.type ?? "kubernetes.io/basic-auth",
    data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, local(v)])),
  };
}

export interface SyncRequest extends Database {
  /** The database of the other cluster. */
  from: string;
}

/**
 * A replica in this cluster that receives each change of a database of
 * another cluster as it happens, and that the other database waits for before
 * confirming a commit. It also keeps reading the bucket, so it catches up on
 * its own when the connection comes back. Run again, it renews what it
 * copied: the certificate, which the other cluster renews every few months,
 * and the addresses, if the nodes changed.
 */
export async function syncReplica(spec: Spec, config: BackupConfig, req: SyncRequest, run: Kubectl, peer: Peer, ownAddresses: string[], opts: Options = {}): Promise<string> {
  const { log = () => {}, sleep = realSleep } = opts;
  if (peer.spec.name === spec.name) throw new SpecError("--from-spec is the spec of another cluster, the one that has the database.");
  checkDatabase(spec, req);
  await requireInstalled(run);
  await requireInstalled(peer.run, peer.spec.name);
  const there = async (path: string) => (await peer.run(["get", CLUSTERS, req.from, ...inDb, "--ignore-not-found", "-o", `jsonpath={${path}}`])).trim();
  if (!(await there(".metadata.name"))) throw new SpecError(`Cluster '${peer.spec.name}' has no database '${req.from}'.`);
  if ((await there(".spec.replica.enabled")) === "true") throw new SpecError(`Database '${req.from}' of cluster '${peer.spec.name}' is itself a replica; follow the main one.`);
  // With one instance a commit would wait for this replica alone, and stop whenever this cluster is cut off.
  if (Number(await there(".spec.instances")) < 2) throw new SpecError(`Database '${req.from}' of cluster '${peer.spec.name}' has one instance. It needs 2, so that its writes go on when this cluster is cut off.`);
  requireOpen(peer, SYNC.port, `Replica of ${req.from} in ${spec.name}`, ownAddresses);

  const renewing = await exists(run, req.name);
  if (renewing) {
    const mine = async (path: string) => (await run(["get", CLUSTERS, req.name, ...inDb, "-o", `jsonpath={${path}}`])).trim();
    // Promoted, it is a database of its own: the other one must not wait for it.
    if ((await mine(".spec.replica.enabled")) !== "true") throw new SpecError(`Database '${req.name}' accepts writes: it is not a replica any more. Nothing was changed.`);
    if (!(await mine(".spec.externalClusters[0].connectionParameters.host"))) throw new SpecError(`There is already a database '${req.name}', and it follows only from the bucket. Nothing was changed.`);
  }

  const standby = peerName(spec.name, req.name);
  const stream: Stream = {
    hosts: peer.addresses, port: SYNC.port, applicationName: standby,
    caSecret: `${req.name}-source-ca`, certSecret: `${req.name}-source-replication`, appSecret: `${req.name}-app`,
  };
  log(`Copying the certificates of '${req.from}' from cluster '${peer.spec.name}'`);
  const copy = async (from: string, to: string, keys: string[]): Promise<Obj> => {
    const { data = {} } = JSON.parse(await peer.run(["get", "secret", from, ...inDb, "-o", "json"])) as { data?: Record<string, string> };
    const absent = keys.filter((k) => !data[k]);
    if (absent.length) throw new SpecError(`Secret ${from} of cluster '${peer.spec.name}' has no ${absent.join(", ")}.`);
    return { apiVersion: "v1", kind: "Secret", metadata: { ...meta(to), annotations: expiry(data["tls.crt"]) }, type: "Opaque", data: Object.fromEntries(keys.map((k) => [k, data[k]!])) };
  };
  await apply(run, [
    await copy(`${req.from}-ca`, stream.caSecret, ["ca.crt"]),
    await copy(`${req.from}-replication`, stream.certSecret, ["tls.crt", "tls.key"]),
    appCredentials(JSON.parse(await peer.run(["get", "secret", `${req.from}-app`, ...inDb, "-o", "json"])), req.from, req.name),
  ]);

  log(`Opening port ${SYNC.port} for '${req.from}' and making its commits wait for '${standby}'`);
  await peer.run(["patch", CLUSTERS, req.from, ...inDb, "--type=merge", "-p", JSON.stringify(sourcePatch(req.from, standby))]);

  if (renewing) {
    // The addresses may have changed; the certificates are read again on reconnecting.
    await run(["patch", CLUSTERS, req.name, ...inDb, "--type=json", "-p", JSON.stringify([{ op: "replace", path: "/spec/externalClusters/0/connectionParameters/host", value: stream.hosts.join(",") }])]);
  } else {
    await restoreDatabase(spec, config, { ...req, fromCluster: peer.spec.name, at: undefined }, run, opts, true, stream);
  }

  log("Waiting until the main database confirms each commit with this replica");
  const primary = await there(".status.currentPrimary");
  let state = "";
  for (let waited = 0; ; waited += 10) {
    state = (await peer.run(["exec", primary, ...inDb, "-c", "postgres", "--", "psql", "-U", "postgres", "-tAc",
      `select state || ' ' || sync_state from pg_stat_replication where application_name = '${standby}'`]).catch(() => "")).trim();
    if (state === "streaming sync" || waited >= SYNC.waitSeconds) break;
    await sleep(10_000);
  }
  if (state !== "streaming sync") {
    throw new SpecError([
      `'${req.name}' was ${renewing ? "renewed" : "created"}, but '${req.from}' does not wait for it yet (${state || "not connected"}). Meanwhile it follows from the bucket, up to ${POSTGRES.archiveSeconds / 60} minute(s) behind.`,
      `Check that port ${SYNC.port} of cluster '${peer.spec.name}' is reachable from here, and see kubectl -n ${namespace} logs ${req.name}-1 -c postgres.`,
    ].join("\n"));
  }
  return [
    `Database '${req.name}' ${renewing ? "was renewed, and" : `is running as a replica of '${req.from}' of cluster '${peer.spec.name}', and`} receives each change as it happens.`,
    `'${req.from}' confirms a commit only once '${req.name}' has it on disk; when this cluster is cut off, once a replica of its own has it.`,
    "Run this again every month: the certificate copied here expires when the other cluster renews its own.",
    "To make it the main one, when the other is lost: failover, which promotes every database of this cluster.",
  ].join("\n");
}
