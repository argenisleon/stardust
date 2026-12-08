import { randomBytes } from "node:crypto";
import type { Kubectl } from "./ingress.js";
import { POSTGRES } from "./postgres.js";
import { SpecError } from "./spec.js";

/**
 * Redis in the cluster, for queues and caches: Valkey, which speaks the same
 * protocol (Laravel, Sidekiq, BullMQ, Celery... work unchanged) under the BSD
 * license. One instance with its own disk.
 *
 * Made for queues: every write goes to an append-only file on the disk, flushed
 * every second, so a restart keeps the jobs; and when its memory is full it
 * refuses new writes instead of evicting keys, which would drop jobs. It has no
 * backups and no copy in a standby cluster: what it holds is meant to be
 * worked through, not kept.
 */

type Obj = Record<string, unknown>;

const REDIS = {
  namespace: POSTGRES.namespace,
  image: "docker.io/valkey/valkey:9.2.1@sha256:1b0f8bddc9e92cfb06880738844dcfab84133c7b6a4825f5379cfcd7b8d53c70",
  port: 6379,
  label: "stardust.dev/redis",
  /** Of the memory of its container, what it may fill with data: the rest is for rewriting its file and for clients. */
  dataShare: 0.75,
};

const { namespace } = REDIS;
const labels = { "app.kubernetes.io/managed-by": "stardust" };
const meta = (name: string, extra: Record<string, string> = {}) => ({ name, namespace, labels: { ...labels, ...extra } });
const inDb = ["-n", namespace];

export interface Redis {
  name: string;
  /** GiB of its disk. */
  size: number;
  /** Memory of its container, as 256Mi or 1Gi: request and limit. */
  memory: string;
}

/** Where it keeps how to reach it: not <name>-app, which is the secret of a database. */
export const secretOf = (name: string) => `${name}-redis`;
const hostOf = (name: string) => `${name}.${namespace}.svc.cluster.local`;

/** How much data it may hold, in bytes. */
export function maxMemory(memory: string): number {
  const m = /^([1-9]\d*)(Mi|Gi)$/.exec(memory);
  if (!m) throw new SpecError(`memory must be such as 256Mi or 1Gi, not '${memory}'.`);
  return Math.floor(Number(m[1]) * (m[2] === "Gi" ? 1024 ** 3 : 1024 ** 2) * REDIS.dataShare);
}

/** Its configuration, which holds the password: kept in its secret, never on a command line. */
export function config(r: Redis, password: string): string {
  return [
    "bind * -::*",
    `port ${REDIS.port}`,
    `requirepass ${password}`,
    "dir /data",
    "appendonly yes",
    "appendfsync everysec",
    `maxmemory ${maxMemory(r.memory)}`,
    // A queue must never lose a job to make room.
    "maxmemory-policy noeviction",
    "",
  ].join("\n");
}

/** The instance, its disk, and how to reach it. */
export function redisManifests(r: Redis, password: string): Obj[] {
  const selector = { [REDIS.label]: r.name };
  const host = hostOf(r.name);
  return [
    {
      apiVersion: "v1", kind: "Secret", metadata: meta(secretOf(r.name)), type: "Opaque",
      stringData: { host, port: String(REDIS.port), password, uri: `redis://:${password}@${host}:${REDIS.port}/0`, "valkey.conf": config(r, password) },
    },
    { apiVersion: "v1", kind: "Service", metadata: meta(r.name, selector), spec: { selector, ports: [{ name: "redis", port: REDIS.port }] } },
    {
      apiVersion: "apps/v1", kind: "StatefulSet", metadata: meta(r.name, selector),
      spec: {
        serviceName: r.name, replicas: 1,
        selector: { matchLabels: selector },
        template: {
          metadata: { labels: { ...labels, ...selector } },
          spec: {
            // The image starts as root and changes to its user valkey (999), which must own the disk.
            securityContext: { seccompProfile: { type: "RuntimeDefault" }, fsGroup: 999 },
            // On SIGTERM it flushes its file to the disk.
            terminationGracePeriodSeconds: 60,
            containers: [{
              name: "valkey", image: REDIS.image,
              args: ["valkey-server", "/etc/valkey/valkey.conf"],
              ports: [{ name: "redis", containerPort: REDIS.port }],
              readinessProbe: { tcpSocket: { port: REDIS.port }, periodSeconds: 5 },
              resources: { requests: { cpu: "50m", memory: r.memory }, limits: { memory: r.memory } },
              volumeMounts: [{ name: "data", mountPath: "/data" }, { name: "config", mountPath: "/etc/valkey", readOnly: true }],
            }],
            volumes: [{ name: "config", secret: { secretName: secretOf(r.name), items: [{ key: "valkey.conf", path: "valkey.conf" }] } }],
          },
        },
        volumeClaimTemplates: [{
          metadata: { name: "data", labels },
          spec: { accessModes: ["ReadWriteOnce"], storageClassName: "stardust", resources: { requests: { storage: `${r.size}Gi` } } },
        }],
      },
    },
  ];
}

export interface Options {
  log?: (message: string) => void;
  /** Its password; random by default. */
  password?: () => string;
}

/** Creates one that is not there. The disks must be installed (storage). */
export async function createRedis(r: Redis, run: Kubectl, opts: Options = {}): Promise<void> {
  const { log = () => {}, password = () => randomBytes(24).toString("hex") } = opts;
  if (!(await run(["get", "storageclass", "stardust", "--ignore-not-found", "-o", "name"])).trim()) throw new SpecError("Redis needs disks: add storage to the platform section of the spec and run platform.");
  if ((await run(["get", `statefulset/${r.name}`, `secret/${secretOf(r.name)}`, ...inDb, "--ignore-not-found", "-o", "name"])).trim()) {
    throw new SpecError(`There is already something called '${r.name}' among the databases of this cluster. Nothing was changed.`);
  }
  log(`Creating Redis '${r.name}'`);
  // The namespace of the databases, which may hold only Redis: as MySQL and PostgreSQL make it.
  const ns = { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { ...labels, "pod-security.kubernetes.io/enforce": "baseline" } } };
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: [ns, ...redisManifests(r, password())] }));
  await run(["rollout", "status", `statefulset/${r.name}`, ...inDb, "--timeout=10m"]);
}

/**
 * Gives one that exists the memory of the spec, keeping its password and disk.
 * It restarts, and reads its jobs back from the disk. Says what it did.
 */
export async function resizeRedis(r: Redis, run: Kubectl, opts: Pick<Options, "log"> = {}): Promise<string> {
  const raw = await run(["get", "secret", secretOf(r.name), ...inDb, "-o", "json"]);
  const data = (JSON.parse(raw) as { data?: Record<string, string> }).data ?? {};
  const read = (key: string) => Buffer.from(data[key] ?? "", "base64").toString("utf8");
  if (read("valkey.conf").split("\n").includes(`maxmemory ${maxMemory(r.memory)}`)) return `Redis '${r.name}': already there.`;
  const password = read("password");
  if (!password) throw new SpecError(`The secret of Redis '${r.name}' has no password; it was not changed.`);
  opts.log?.(`Giving Redis '${r.name}' ${r.memory} of memory`);
  await run(["apply", "-f", "-"], JSON.stringify(redisManifests(r, password)[0]));
  // A change of the pod's template, so it restarts and reads the new configuration.
  await run(["set", "resources", `statefulset/${r.name}`, ...inDb, "-c", "valkey", `--requests=memory=${r.memory}`, `--limits=memory=${r.memory}`]);
  await run(["rollout", "status", `statefulset/${r.name}`, ...inDb, "--timeout=10m"]);
  return `Redis '${r.name}': now ${r.memory} of memory; it restarted and kept its jobs.`;
}

/** How an app reaches it, from its secret: the variables Laravel and most clients read. */
export function redisEnv(secret: string): Record<string, string> {
  const data = (JSON.parse(secret) as { data?: Record<string, string> }).data ?? {};
  const get = (key: string) => {
    if (!data[key]) throw new SpecError(`The secret of the Redis has no '${key}'.`);
    return Buffer.from(data[key]!, "base64").toString("utf8");
  };
  return { REDIS_HOST: get("host"), REDIS_PORT: get("port"), REDIS_PASSWORD: get("password"), REDIS_URL: get("uri") };
}
