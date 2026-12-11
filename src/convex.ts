import { randomBytes } from "node:crypto";
import { installIngress, type Kubectl } from "./ingress.js";
import { POSTGRES } from "./postgres.js";
import { SpecError } from "./spec.js";

/**
 * Self-hosted Convex in the cluster: the open-source `convex-backend` with its
 * `convex-dashboard`, under the FSL license. One single-node backend each (it
 * does not run in several replicas), storing its data in a PostgreSQL database
 * of the platform (postgres.ts), so the backups, the replica in a standby
 * cluster and the failover that PostgreSQL already has cover Convex's data too.
 *
 * The backend keeps uploaded files and some local state on its own disk; that
 * disk is not replicated, so after a failover the database is there but files
 * stored on disk are not (use S3 for files to survive a cluster loss).
 *
 * With `cloudDomain` and `siteDomain` the backend is published over HTTPS, as
 * browser clients need to reach it directly; without them it is reachable only
 * inside the cluster. The dashboard is always reachable only inside the
 * cluster, over `kubectl port-forward`.
 */

type Obj = Record<string, unknown>;

const CONVEX = {
  namespace: POSTGRES.namespace,
  // Pinned by digest: :latest is only a human label, the digest is what is pulled.
  backendImage: "ghcr.io/convex/convex-backend:latest@sha256:2b4141b902e6557e4f238f0dd40d2cd5ab77f5094995d4d0339570a186549bf4",
  dashboardImage: "ghcr.io/convex/convex-dashboard:latest@sha256:50be3198ade5c010e4981e3c247645a79d01cfc8b2b386a312ce692b389f80af",
  /** The Convex API clients connect to (CONVEX_CLOUD_ORIGIN). */
  apiPort: 3210,
  /** Convex HTTP actions (CONVEX_SITE_ORIGIN). */
  sitePort: 3211,
  /** The dashboard, internal only. */
  dashboardPort: 6791,
  label: "stardust.dev/convex",
};

const { namespace } = CONVEX;
const inDb = ["-n", namespace];
const labels = { "app.kubernetes.io/managed-by": "stardust" };
const meta = (name: string, extra: Record<string, string> = {}) => ({ name, namespace, labels: { ...labels, ...extra } });

/** A value of a Kubernetes secret, decoded, or a clear error naming what is missing. */
function decode(data: Record<string, string>, key: string, what: string): string {
  const raw = data[key];
  if (!raw) throw new SpecError(`The ${what} secret has no '${key}'.`);
  return Buffer.from(raw, "base64").toString("utf8");
}

export interface Convex {
  name: string;
  /** A PostgreSQL database of the platform that stores Convex's data. */
  postgres: string;
  /** GiB of the backend's own disk (files and local state). */
  storage: number;
  /** Memory of the backend container, as 512Mi or 2Gi: request and limit. */
  memory: string;
  /** Published API origin (port 3210), or undefined for cluster-only. */
  cloudDomain?: string;
  /** Published HTTP actions origin (port 3211), or undefined for cluster-only. */
  siteDomain?: string;
}

/** The app-facing secret: how an app reaches it (url, siteUrl) and its admin key. Not the backend's own secret. */
export const secretOf = (name: string) => `${name}-convex`;
/** The backend's own secret, with its instance secret and database URL: never given to an app. */
const backendSecretOf = (name: string) => `${name}-convex-backend`;
const hostOf = (name: string) => `${name}.${namespace}.svc.cluster.local`;
const dashboardOf = (name: string) => `${name}-dashboard`;

/** Convex names its database after the instance, with hyphens turned into underscores. */
export const databaseNameOf = (name: string) => name.replace(/-/g, "_");

/** The API and HTTP-actions origins clients use: the public domains when given, the in-cluster service otherwise. */
export function originsOf(c: Convex): { cloud: string; site: string } {
  if (c.cloudDomain && c.siteDomain) return { cloud: `https://${c.cloudDomain}`, site: `https://${c.siteDomain}` };
  const host = hostOf(c.name);
  return { cloud: `http://${host}:${CONVEX.apiPort}`, site: `http://${host}:${CONVEX.sitePort}` };
}

/** The connection string for Convex: the PostgreSQL server, without a database name or query parameters (Convex adds its own database). */
export function postgresUrl(appSecret: string): string {
  const data = (JSON.parse(appSecret) as { data?: Record<string, string> }).data ?? {};
  // From the apps' namespace a short service name does not resolve: use the fully-qualified one.
  const short = decode(data, "host", "PostgreSQL");
  const host = short.includes(".") ? short : `${short}.${namespace}.svc.cluster.local`;
  return `postgresql://${encodeURIComponent(decode(data, "username", "PostgreSQL"))}:${encodeURIComponent(decode(data, "password", "PostgreSQL"))}@${host}:${decode(data, "port", "PostgreSQL")}`;
}

/** The backend's secret: its instance name and secret, and how it reaches PostgreSQL. */
function backendSecret(c: Convex, instanceSecret: string, pgUrl: string): Obj {
  return {
    apiVersion: "v1", kind: "Secret", metadata: meta(backendSecretOf(c.name)), type: "Opaque",
    stringData: { INSTANCE_NAME: c.name, INSTANCE_SECRET: instanceSecret, POSTGRES_URL: pgUrl },
  };
}

/** The backend, its disk, the dashboard, and how to reach them; the ingress when it is published. */
export function convexManifests(c: Convex): Obj[] {
  const selector = { [CONVEX.label]: c.name };
  const { cloud, site } = originsOf(c);
  const dashboard = dashboardOf(c.name);
  const dashSelector = { [CONVEX.label]: dashboard };
  const items: Obj[] = [
    {
      apiVersion: "v1", kind: "Service", metadata: meta(c.name, selector),
      spec: { selector, ports: [{ name: "api", port: CONVEX.apiPort }, { name: "site", port: CONVEX.sitePort }] },
    },
    {
      apiVersion: "apps/v1", kind: "StatefulSet", metadata: meta(c.name, selector),
      spec: {
        serviceName: c.name, replicas: 1,
        selector: { matchLabels: selector },
        template: {
          metadata: { labels: { ...labels, ...selector } },
          spec: {
            securityContext: { seccompProfile: { type: "RuntimeDefault" } },
            terminationGracePeriodSeconds: 30,
            containers: [{
              name: "convex", image: CONVEX.backendImage,
              ports: [{ name: "api", containerPort: CONVEX.apiPort }, { name: "site", containerPort: CONVEX.sitePort }],
              env: [
                { name: "CONVEX_CLOUD_ORIGIN", value: cloud },
                { name: "CONVEX_SITE_ORIGIN", value: site },
                // No call home from a self-hosted backend.
                { name: "DISABLE_BEACON", value: "true" },
              ],
              envFrom: [{ secretRef: { name: backendSecretOf(c.name) } }],
              readinessProbe: { httpGet: { path: "/version", port: CONVEX.apiPort }, periodSeconds: 5 },
              resources: { requests: { cpu: "100m", memory: c.memory }, limits: { memory: c.memory } },
              volumeMounts: [{ name: "data", mountPath: "/convex/data" }],
            }],
          },
        },
        volumeClaimTemplates: [{
          metadata: { name: "data", labels },
          spec: { accessModes: ["ReadWriteOnce"], storageClassName: "stardust", resources: { requests: { storage: `${c.storage}Gi` } } },
        }],
      },
    },
    {
      apiVersion: "v1", kind: "Service", metadata: meta(dashboard, dashSelector),
      spec: { selector: dashSelector, ports: [{ name: "http", port: CONVEX.dashboardPort }] },
    },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata: meta(dashboard, dashSelector),
      spec: {
        replicas: 1, strategy: { type: "Recreate" },
        selector: { matchLabels: dashSelector },
        template: {
          metadata: { labels: { ...labels, ...dashSelector } },
          spec: {
            securityContext: { seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: "dashboard", image: CONVEX.dashboardImage,
              ports: [{ name: "http", containerPort: CONVEX.dashboardPort }],
              // The browser reaching the dashboard over port-forward calls the API at this origin: the public one when published, else the port-forwarded API.
              env: [{ name: "NEXT_PUBLIC_DEPLOYMENT_URL", value: c.cloudDomain ? cloud : `http://127.0.0.1:${CONVEX.apiPort}` }],
              resources: { requests: { cpu: "50m", memory: "256Mi" }, limits: { memory: "512Mi" } },
            }],
          },
        },
      },
    },
  ];
  if (c.cloudDomain && c.siteDomain) items.push(ingressOf(c));
  return items;
}

/** Each origin on its own host name, routed to its port, with one certificate cert-manager asks Let's Encrypt for. */
function ingressOf(c: Convex): Obj {
  const hosts = [c.cloudDomain!, c.siteDomain!];
  const rule = (host: string, port: number) => ({ host, http: { paths: [{ path: "/", pathType: "Prefix", backend: { service: { name: c.name, port: { number: port } } } }] } });
  return {
    apiVersion: "networking.k8s.io/v1", kind: "Ingress",
    metadata: { ...meta(c.name, { [CONVEX.label]: c.name }), annotations: { "cert-manager.io/cluster-issuer": "letsencrypt" } },
    spec: {
      ingressClassName: "traefik",
      tls: [{ hosts, secretName: `${c.name}-convex-tls` }],
      rules: [rule(c.cloudDomain!, CONVEX.apiPort), rule(c.siteDomain!, CONVEX.sitePort)],
    },
  };
}

export interface Options {
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** The instance secret; random by default. */
  instanceSecret?: () => string;
  /** For the Let's Encrypt issuer, when the Convex is published. */
  email?: string;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Creates a Convex that is not there. The disks must be installed, and its PostgreSQL database must exist. */
export async function createConvex(c: Convex, run: Kubectl, opts: Options = {}): Promise<void> {
  const { log = () => {}, sleep = realSleep, instanceSecret = () => randomBytes(32).toString("hex") } = opts;
  if (!(await run(["get", "storageclass", "stardust", "--ignore-not-found", "-o", "name"])).trim()) throw new SpecError("Convex needs disks: add storage to the platform section of the spec and run platform.");
  if ((await run(["get", `statefulset/${c.name}`, `secret/${backendSecretOf(c.name)}`, ...inDb, "--ignore-not-found", "-o", "name"])).trim()) {
    throw new SpecError(`There is already something called '${c.name}' among the databases of this cluster. Nothing was changed.`);
  }
  const pgUrl = await postgresServerUrl(c.postgres, run);
  await ensureConvexDatabase(c, run, log);

  // Published: it needs Traefik, cert-manager and the Let's Encrypt issuer, as apps do (ingress.ts). cert-manager is already there, as its PostgreSQL uses it.
  if (c.cloudDomain) {
    log(`Installing the ingress controller and the Let's Encrypt issuer, to publish Convex '${c.name}'`);
    await installIngress(run, opts.email, sleep);
  }

  log(`Creating Convex '${c.name}'`);
  const ns = { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { ...labels, "pod-security.kubernetes.io/enforce": "baseline" } } };
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: [ns, backendSecret(c, instanceSecret(), pgUrl), ...convexManifests(c)] }));
  await run(["rollout", "status", `statefulset/${c.name}`, ...inDb, "--timeout=10m"]);
  await run(["rollout", "status", `deployment/${dashboardOf(c.name)}`, ...inDb, "--timeout=5m"]);

  log(`Generating the admin key of '${c.name}'`);
  await saveAppSecret(c, run, sleep);
}

/** Builds the connection string from the PostgreSQL database's app secret, failing clearly when it is missing. */
async function postgresServerUrl(pg: string, run: Kubectl): Promise<string> {
  const raw = await run(["get", "secret", `${pg}-app`, ...inDb, "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) throw new SpecError(`Convex uses PostgreSQL '${pg}', which this cluster does not have. Add it to platform.postgres and run platform.`);
  return postgresUrl(raw);
}

/** Creates the database Convex owns, as the PostgreSQL superuser, when it is not there. Convex connects as the app user, which owns it. */
async function ensureConvexDatabase(c: Convex, run: Kubectl, log: (m: string) => void): Promise<void> {
  const db = databaseNameOf(c.name);
  const primary = (await run(["get", "clusters.postgresql.cnpg.io", c.postgres, ...inDb, "-o", "jsonpath={.status.currentPrimary}"])).trim();
  if (!primary) throw new SpecError(`PostgreSQL '${c.postgres}' has no running primary yet; wait for its apply to finish and run this again.`);
  const psql = (query: string) => run(["exec", primary, ...inDb, "-c", "postgres", "--", "psql", "-U", "postgres", "-tAc", query]);
  const there = (await psql(`select 1 from pg_database where datname = '${db}'`)).trim();
  if (there === "1") return;
  log(`Creating the PostgreSQL database '${db}' for Convex, owned by the app user`);
  await psql(`create database ${db} owner app`);
}

/** The app-facing secret: how an app reaches Convex (url, siteUrl) and its admin key. */
function appSecret(c: Convex, adminKey: string): Obj {
  const { cloud, site } = originsOf(c);
  return {
    apiVersion: "v1", kind: "Secret", metadata: meta(secretOf(c.name), { [CONVEX.label]: c.name }), type: "Opaque",
    stringData: { url: cloud, siteUrl: site, adminKey },
  };
}

/** After the backend runs: its admin key (deterministic from its instance name and secret) in the app-facing secret, with how to reach it. */
async function saveAppSecret(c: Convex, run: Kubectl, sleep: (ms: number) => Promise<void>): Promise<void> {
  const adminKey = await generateAdminKey(c.name, run, sleep);
  await run(["apply", "-f", "-"], JSON.stringify(appSecret(c, adminKey)));
}

/** Runs Convex's own script in the backend pod to print the admin key. It is deterministic, so running it again returns the same key. */
export async function generateAdminKey(name: string, run: Kubectl, sleep: (ms: number) => Promise<void> = realSleep): Promise<string> {
  const pod = `${name}-0`;
  const key = /^[A-Za-z0-9_-]+\|[0-9a-f]{40,}$/m;
  let last = "";
  for (let attempt = 1; attempt <= 12; attempt++) {
    const out = await run(["exec", pod, ...inDb, "-c", "convex", "--", "./generate_admin_key.sh"]).catch((err: Error) => {
      last = err.message;
      return "";
    });
    const found = out.split(/\r?\n/).map((l) => l.trim()).find((l) => key.test(l));
    if (found) return found;
    if (out.trim()) last = out.trim();
    await sleep(5_000);
  }
  throw new SpecError(`Could not read the admin key of Convex '${name}' from its backend: ${last.split("\n").slice(-1)[0] || "no output"}. See kubectl -n ${namespace} logs ${pod} -c convex.`);
}

/**
 * Gives a Convex that exists the memory and published origins of the spec,
 * keeping its disk, its instance secret and its database. The backend restarts.
 */
export async function resizeConvex(c: Convex, run: Kubectl, opts: Pick<Options, "log"> = {}): Promise<string> {
  const changes: string[] = [];
  const { cloud, site } = originsOf(c);
  // The origins the backend runs with now; a change restarts it.
  const envOf = async (name: string) => (await run(["get", "statefulset", c.name, ...inDb, "-o", `jsonpath={.spec.template.spec.containers[0].env[?(@.name=="${name}")].value}`])).trim();
  if ((await envOf("CONVEX_CLOUD_ORIGIN")) !== cloud || (await envOf("CONVEX_SITE_ORIGIN")) !== site) {
    opts.log?.(`Updating the published origins of Convex '${c.name}'`);
    // Re-apply the whole set: the Service, the ingress and the origins follow the spec. The backend secret and disk are untouched.
    await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: convexManifests(c) }));
    // The app-facing secret holds the origins too; keep its admin key.
    const raw = await run(["get", "secret", secretOf(c.name), ...inDb, "-o", "json"]);
    const adminKey = Buffer.from((JSON.parse(raw) as { data?: Record<string, string> }).data?.adminKey ?? "", "base64").toString("utf8");
    await run(["apply", "-f", "-"], JSON.stringify(appSecret(c, adminKey)));
    changes.push("published origins");
  }
  const mem = (await run(["get", "statefulset", c.name, ...inDb, "-o", "jsonpath={.spec.template.spec.containers[0].resources.limits.memory}"])).trim();
  if (mem !== c.memory) {
    opts.log?.(`Giving Convex '${c.name}' ${c.memory} of memory`);
    await run(["set", "resources", `statefulset/${c.name}`, ...inDb, "-c", "convex", `--requests=memory=${c.memory}`, `--limits=memory=${c.memory}`]);
    changes.push(`${c.memory} of memory`);
  }
  if (!changes.length) return `Convex '${c.name}': already there.`;
  await run(["rollout", "status", `statefulset/${c.name}`, ...inDb, "--timeout=10m"]);
  return `Convex '${c.name}': updated ${changes.join(" and ")}; it restarted.`;
}

/** How an app reaches Convex, from its secret: the client URL, and what CI needs to deploy functions. */
export function convexEnv(secret: string): Record<string, string> {
  const data = (JSON.parse(secret) as { data?: Record<string, string> }).data ?? {};
  const url = decode(data, "url", "Convex");
  return {
    // What a browser or server client connects to.
    CONVEX_URL: url,
    // What `npx convex deploy` uses to push functions to the self-hosted backend.
    CONVEX_SELF_HOSTED_URL: url,
    CONVEX_SELF_HOSTED_ADMIN_KEY: decode(data, "adminKey", "Convex"),
    CONVEX_SITE_URL: decode(data, "siteUrl", "Convex"),
  };
}
