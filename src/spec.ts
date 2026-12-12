import YAML from "yaml";
import { z } from "zod";
import { diskOf } from "./disks.js";

export const PROVIDERS = ["hetzner", "vultr", "digitalocean", "gcp", "aws"] as const;
export type Provider = (typeof PROVIDERS)[number];

export const SIZES = ["small", "medium", "large"] as const;
export type Size = (typeof SIZES)[number];

export const Name = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,30}$/, "lowercase letters, digits and hyphens; must start with a letter");

export const Ipv4Cidr = z
  .string()
  .regex(/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/, "must be an IPv4 CIDR such as 203.0.113.7/32");

const Port = z.number().int().min(1).max(65535);
const Memory = z.string().regex(/^[1-9]\d*(Mi|Gi)$/, "must be memory such as 256Mi or 1Gi");

/** Talos API, trustd, Kubernetes API and KubeSpan: their own rules decide who reaches them. */
export const RESERVED_PORTS = [50000, 50001, 6443, 51820];

const LoadBalancer = z.strictObject({
  ports: z.array(z.strictObject({ listen: Port, target: Port })).min(1),
});

const ControlPlane = z.strictObject({
  size: z.enum(SIZES).default("small"),
  count: z.union([z.literal(1), z.literal(3), z.literal(5)]).default(1),
});

/** The bounds of an autoscale, of a pool's nodes or an app's replicas. */
const AutoscaleBounds = { min: z.number().int().min(1).max(100), max: z.number().int().min(1).max(100) };

const Pool = z.strictObject({
  name: Name,
  size: z.enum(SIZES).default("small"),
  count: z.number().int().min(0).max(100),
  loadBalancer: LoadBalancer.optional(),
  /**
   * Lets the cluster add and remove nodes of this pool on its own, within these
   * bounds, according to the pods waiting for room. `count` is then only the
   * size at the first deployment.
   */
  autoscale: z.strictObject(AutoscaleBounds).optional(),
});

const Host = z.string().max(253).regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/, "must be a host name such as app.example.com");

/** Names in one certificate of Let's Encrypt. */
const MAX_DOMAINS = 100;

/** The host names an app is published at, from `domain` or `domains`; the first is the main one. Empty when it is not published. */
export const domainsOf = (app: { domain?: string; domains?: string[] }): string[] => app.domains ?? (app.domain ? [app.domain] : []);

/**
 * An application the cluster runs from an image in GitHub's registry. With a
 * tag, the cluster follows it: a new image under that tag is deployed within a
 * minute. With a digest it stays on that image.
 */
const App = z.strictObject({
  name: Name.refine((n) => !n.startsWith("stardust-"), "names starting with 'stardust-' are reserved"),
  image: z.string().regex(
    /^(ghcr|docker)\.io\/[a-z0-9]+([._-]+[a-z0-9]+)*(\/[a-z0-9]+([._-]+[a-z0-9]+)*)+(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{64})?$/,
    "must be an image in ghcr.io or a public one in docker.io, in lowercase, such as ghcr.io/owner/app:main or docker.io/library/nginx:1.29",
  ),
  /**
   * Where the application listens; it also receives it as PORT. Without it the
   * application is a background process, such as a queue worker: no traffic
   * reaches it and it has no `domain` or `healthcheck`.
   */
  port: Port.optional(),
  /** Replaces the CMD of the image, as in Docker Compose; its ENTRYPOINT still runs. */
  command: z.array(z.string().min(1)).min(1).optional(),
  /** How long it may take to finish its work after it is told to stop (SIGTERM), before it is killed. */
  stopSeconds: z.number().int().min(1).max(3600).default(30),
  /** Published at https://<domain> with a certificate. Without it (or `domains`), only the cluster reaches the application. */
  domain: Host.optional(),
  /**
   * Several host names instead of one `domain`, such as the apex, www and the
   * domains of customers: each is routed to the app and all are in its one
   * certificate. The first is the main one, where a single one is needed.
   */
  domains: z.array(Host).min(1).max(MAX_DOMAINS, `at most ${MAX_DOMAINS} domains per app: Let's Encrypt puts no more names in one certificate`).optional(),
  /** What each replica asks for. Memory is also its limit. */
  cpu: z.string().regex(/^([1-9]\d*m|[1-9]\d*|\d+\.\d+)$/, "must be CPU such as 250m or 1").default("100m"),
  memory: Memory.default("256Mi"),
  /** 2 when neither this nor `autoscale` is given. */
  replicas: z.number().int().min(1).max(100).optional(),
  /** Adds and removes replicas to keep their CPU use near `cpuPercent` of what they ask for. */
  autoscale: z.strictObject({
    ...AutoscaleBounds,
    cpuPercent: z.number().int().min(10).max(95).default(70),
  }).optional(),
  /** Path that answers 200 when a replica can take requests. Without it, an open port counts as ready. */
  healthcheck: z.string().regex(/^\/\S*$/, "must be a path such as /health").optional(),
  /**
   * File of encrypted variables, from the folder of the spec, such as
   * secrets/shop.env (see secrets.ts). Several apps may share one.
   */
  secrets: z.string().min(1).refine((p) => !/^([a-zA-Z]:)?[\\/]/.test(p) && !p.split(/[\\/]/).includes(".."), "must be a path inside the folder of the spec, such as secrets/shop.env").optional(),
  /**
   * Variables kept in Infisical, read with the infisical CLI at deploy time: a project (its id), an
   * environment and a folder. The file of `secrets` wins over them, and the cluster's database and Redis over both.
   */
  infisical: z.strictObject({
    project: z.string().regex(/^[0-9a-f-]{36}$/, "the id of the Infisical project (Project Settings), such as dfabd144-51fb-44da-ac61-a415c293ffb8"),
    environment: z.string().regex(/^[a-z0-9-]{1,64}$/, "the slug of an environment of the project, such as dev or prod").default("prod"),
    path: z.string().regex(/^\/[A-Za-z0-9_\-/]*$/, "a folder of the project, such as / or /web").default("/"),
  }).optional(),
  /** A database of the cluster (MySQL or PostgreSQL): the app gets how to reach it as DATABASE_URL and DB_ variables. */
  database: Name.optional(),
  /** A Redis of the platform: the app gets how to reach it as REDIS_URL and REDIS_HOST, REDIS_PORT, REDIS_PASSWORD. */
  redis: Name.optional(),
  /** A self-hosted Convex of the platform: the app gets CONVEX_URL, CONVEX_SELF_HOSTED_URL and CONVEX_SELF_HOSTED_ADMIN_KEY, so it can call it and so CI can deploy functions. */
  convex: Name.optional(),
  /**
   * Its own Prometheus metrics, kept with the cluster's when platform.telemetry
   * is on (telemetry.ts): `port` (the app's when not given) and `path`. Pods
   * with a container port named metrics are scraped even without this;
   * `enabled: false` stops it.
   */
  metrics: z.strictObject({
    enabled: z.boolean().default(true),
    port: Port.optional(),
    path: z.string().regex(/^\/\S*$/, "must be a path such as /metrics").default("/metrics"),
  }).optional(),
  /** Not for passwords: these are stored in the spec. */
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a variable name"), z.string()).default({}),
});

const DbName = z.string().regex(/^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/, "up to 32 lowercase letters, digits and hyphens, starting with a letter");
const DbSize = z.number().int().min(1).max(16384).default(10);

/**
 * What `apply` installs in the cluster after the machines, in this order, and
 * before the apps. Databases are created once; one that leaves the list is kept.
 */
/** Another spec, from the folder of this one: both are deployed from the same place. */
const SpecPath = z.string().min(1).refine((p) => !/^([a-zA-Z]:)?[\\/]/.test(p), "must be a path from the folder of this spec, such as a.yaml");

/**
 * Sends the visitors of the domains of the apps to the cluster that works
 * (traffic/): `cloudflare` is Cloudflare Load Balancing; `{ witness: [specs] }`
 * is DNS answered by those witnesses, each in a provider of its own.
 */
const Traffic = z.union([z.literal("cloudflare"), z.strictObject({ witness: z.array(SpecPath).min(1) })]);

/** Queries slower than this many seconds go to the database's logs, which logs reads (slow-queries.ts). Off without it. */
const SlowQueries = z.number().min(0.01).max(3600).optional();

const Platform = z.strictObject({
  /** Volumes on the disks of the provider (DigitalOcean, Vultr); databases need them. */
  storage: z.boolean().default(false),
  /**
   * One instance each, with an encrypted dump (mysql.ts): every day, or every
   * hour (`backups: hourly`) when losing up to a day of data is too much, as
   * with a cold standby that is restored from the dumps. GiB of disk.
   */
  mysql: z.array(z.strictObject({ name: DbName, size: DbSize, backups: z.enum(["daily", "hourly"]).optional(), slowQueries: SlowQueries })).default([]),
  /** With replicas on other nodes and continuous backups (postgres.ts). GiB of disk of each instance. */
  postgres: z.array(z.strictObject({ name: DbName, size: DbSize, instances: z.number().int().min(1).max(5).default(2), slowQueries: SlowQueries })).default([]),
  /** For queues and caches, one instance each, kept on its disk and never evicting (redis.ts). GiB of disk; memory of the instance. */
  redis: z.array(z.strictObject({ name: DbName, size: DbSize.default(1), memory: Memory.default("256Mi") })).default([]),
  /**
   * Self-hosted Convex, one single-node backend each, storing its data in a
   * PostgreSQL database of this platform (convex.ts). The dashboard runs beside
   * it, reachable only inside the cluster. With `cloudDomain` and `siteDomain`
   * the backend is also published over HTTPS, for browser clients; without
   * them it is reachable only inside the cluster.
   */
  convex: z.array(z.strictObject({
    name: DbName,
    /** A PostgreSQL database of this platform that stores Convex's data: dedicate it to one Convex, as Convex owns its tables. */
    postgres: DbName,
    /** GiB of the disk the backend keeps its files on (uploaded files and local state); the database itself is in PostgreSQL. */
    storage: DbSize.default(10),
    /** Memory of the backend container, as 512Mi or 2Gi: request and limit. */
    memory: Memory.default("1Gi"),
    /** Published at https://<cloudDomain>: the Convex API (port 3210) that clients connect to. Needs siteDomain too. */
    cloudDomain: Host.optional(),
    /** Published at https://<siteDomain>: Convex HTTP actions (port 3211) that clients call. Needs cloudDomain too. */
    siteDomain: Host.optional(),
  })).default([]),
  /**
   * Sends the metrics of the nodes, pods and databases to a witness that keeps
   * them (telemetry.ts), by the path to its spec, from the folder of this one.
   */
  telemetry: z.strictObject({
    witness: SpecPath,
    /** Scrapes, without annotations, every container port named metrics in any namespace. */
    metricsPorts: z.boolean().default(true),
    /**
     * An exporter for each MySQL and Redis; a watcher in the cluster adds and
     * removes them as the databases come and go, between applies too.
     */
    exporters: z.boolean().default(true),
    /** The logs of every pod, when the witness keeps them (its telemetry.logs). */
    logs: z.boolean().default(true),
  }).optional(),
});

const SpecObject = z
  .strictObject({
    name: Name,
    /** A cluster lives in a single provider and region; run one cluster per provider. */
    provider: z.enum(PROVIDERS),
    region: z.string().min(1),
    talosVersion: z.string().regex(/^v\d+\.\d+\.\d+$/).optional(),
    kubernetesVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
    /** Who may reach the Talos API (50000) and the Kubernetes API (6443). */
    adminCidrs: z.array(Ipv4Cidr).min(1),
    controlPlane: ControlPlane,
    pools: z.array(Pool).default([]),
    /**
     * More ports open on every node, each only to the addresses given: for
     * example the nodes of another cluster that follows a database of this one
     * (a standby). What answers on the port is up to the cluster.
     */
    inbound: z.array(z.strictObject({
      port: Port,
      from: z.array(Ipv4Cidr).min(1),
      note: z.string().regex(/^[ -~]{1,60}$/, "up to 60 plain characters").optional(),
    })).optional(),
    providers: z
      .strictObject({
        hetzner: z.strictObject({ imageSelector: z.string().default("os=talos") }).optional(),
        digitalocean: z.strictObject({ sshKeys: z.array(z.string()).default([]) }).optional(),
        /** `zone` defaults to the first zone of the region (`<region>-a`, or `-b` in us-east1 and europe-west1); `image` is the name of the Talos image uploaded to the project. */
        gcp: z.strictObject({ zone: z.string().optional(), image: z.string().optional() }).optional(),
        /** `zone` defaults to the region's "a" zone (`us-east-1a`); `ami` replaces the official Talos image of the region. */
        aws: z.strictObject({ zone: z.string().regex(/^[a-z]{2}-[a-z]+-\d[a-z]$/, "an availability zone, such as us-east-1a").optional(), ami: z.string().regex(/^ami-[0-9a-f]{8,17}$/, "an AMI id, such as ami-0123456789abcdef0").optional() }).optional(),
      })
      .default({}),
    /**
     * Where the tokens of this cluster are kept when its folder is linked to Infisical: the environment
     * of that project, such as staging. Each environment of an app (test, production) names its own, so
     * the tokens of one are never used on another. Without it, STARDUST_INFISICAL_ENV, or prod.
     */
    credentials: z.strictObject({
      infisical: z.string().regex(/^[a-z0-9-]{1,64}$/, "the slug of an environment of the Infisical project, such as staging or prod"),
    }).optional(),
    /** Installed by `apply` after the machines; see Platform. */
    platform: Platform.optional(),
    /** Deployed by `apply` after the platform, and by the `apps` command alone. */
    apps: z.array(App).optional(),
    /**
     * This cluster stands by for another, in another cloud (standby.ts): `apply`
     * keeps a copy in sync of the databases named, and `failover` makes this
     * cluster the main one when the other is lost.
     */
    standby: z.strictObject({
      /** The spec of the main cluster, from the folder of this one. Deployed from the same place. */
      of: SpecPath,
      /**
       * Databases of the `platform` of the main cluster, PostgreSQL or MySQL.
       * None when the apps use a database outside both clusters (such as AWS
       * RDS): the standby then only keeps the apps ready.
       */
      databases: z.array(DbName).default([]),
      /**
       * Cold: the cluster is not created until it is activated (cold.ts), so it
       * costs nothing while it waits. `activate` creates it, restores its
       * databases from the main cluster's newest backups, starts every app and
       * sends the visitors to it. Slower than a warm standby, and it loses
       * what changed after those backups.
       */
      cold: z.boolean().optional(),
      /**
       * Who sends the visitors of the domains of the apps to the cluster that works.
       */
      traffic: Traffic.optional(),
    }).optional(),
    /**
     * This cluster and another, in another cloud, run the same apps and hold
     * the same databases: one is the main cluster and the other stands by for
     * it (pair.ts). Both specs carry the section, each naming the other, and
     * neither says which is the main one: that is read from the clusters, so a
     * failover changes no file.
     */
    pair: z.strictObject({
      /** The spec of the other cluster, from the folder of this one. Deployed from the same place. */
      with: SpecPath,
      /**
       * Databases of the `platform` of both clusters, PostgreSQL or MySQL.
       * None when the apps use a database outside both clusters (such as AWS
       * RDS): the pair then holds only the apps, and the role of each cluster
       * is kept on a mark in it (pair.ts).
       */
      databases: z.array(DbName).default([]),
      /** As standby.traffic. */
      traffic: Traffic.optional(),
    }).optional(),
    /**
     * Where the `monitor` command makes this cluster report the state of its
     * database replicas (monitor/): `cloudflare`, the default, or a witness
     * machine on a third provider, by the path to its spec (witness/).
     */
    monitor: z.union([z.literal("cloudflare"), z.strictObject({ witness: SpecPath })]).optional(),
    /**
     * The cache this cluster takes its Talos image from, by the path to its
     * spec (cache/): the machines boot from the image the cache keeps in the
     * account, instead of uploading one for this cluster.
     */
    cache: SpecPath.optional(),
  });

function checkCache(spec: Raw, ctx: Ctx): void {
  if (spec.cache && spec.provider !== "digitalocean") issue(ctx, ["cache"], "a cache is only available on DigitalOcean for now");
}

type Raw = z.infer<typeof SpecObject>;
type Ctx = z.RefinementCtx;
const issue = (ctx: Ctx, path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });

function checkInbound(spec: Raw, ctx: Ctx): void {
  const ports = new Set<number>();
  (spec.inbound ?? []).forEach((rule, i) => {
    if (RESERVED_PORTS.includes(rule.port)) issue(ctx, ["inbound", i, "port"], `port ${rule.port} is used by the cluster itself`);
    if (ports.has(rule.port)) issue(ctx, ["inbound", i, "port"], `port ${rule.port} is listed twice; put all its addresses in one entry`);
    ports.add(rule.port);
  });
}

function checkAppMetrics(app: NonNullable<Raw["apps"]>[number], i: number, ctx: Ctx): void {
  if (app.metrics?.enabled && app.port === undefined && app.metrics.port === undefined) issue(ctx, ["apps", i, "metrics", "port"], "an app without port needs metrics.port: where its metrics are served");
}

/** Why a domain of an app cannot be there: listed twice in it, or taken by another app. */
const domainClash = (d: string, mine: Set<string>, seen: Set<string>): string | undefined =>
  mine.has(d) ? `domain '${d}' is listed twice` : seen.has(d) ? `domain '${d}' is used by another app` : undefined;

/** Each domain of an app once in the whole spec, and only on an app that listens. */
function checkAppDomains(app: NonNullable<Raw["apps"]>[number], i: number, seen: Set<string>, ctx: Ctx): void {
  const hosts = domainsOf(app);
  const at = ["apps", i, app.domains ? "domains" : "domain"];
  if (app.domain && app.domains) issue(ctx, ["apps", i, "domain"], "give domain or domains, not both: put every host name in domains");
  if (app.port === undefined && hosts.length) issue(ctx, at, "an app without port cannot have a domain");
  const mine = new Set<string>();
  for (const d of hosts) {
    const clash = domainClash(d, mine, seen);
    if (clash) issue(ctx, at, clash);
    mine.add(d);
  }
  for (const d of mine) seen.add(d);
}

function checkApps(spec: Raw, ctx: Ctx): void {
  const apps = new Set<string>();
  const domains = new Set<string>();
  (spec.apps ?? []).forEach((app, i) => {
    if (apps.has(app.name)) issue(ctx, ["apps", i, "name"], `duplicate app name '${app.name}'`);
    apps.add(app.name);
    checkAppDomains(app, i, domains, ctx);
    if (app.replicas !== undefined && app.autoscale) issue(ctx, ["apps", i, "replicas"], "give replicas or autoscale, not both");
    if (app.port === undefined && app.healthcheck) issue(ctx, ["apps", i, "healthcheck"], "an app without port cannot have a healthcheck");
    checkAppMetrics(app, i, ctx);
    if (app.autoscale && app.autoscale.min > app.autoscale.max) issue(ctx, ["apps", i, "autoscale"], "min must not be greater than max");
  });
}

/** The disks of a region may have a smallest size: 40 GiB for the HDD ones of Vultr. */
function checkDiskSizes(spec: Raw, platform: NonNullable<Raw["platform"]>, ctx: Ctx): void {
  const min = diskOf(spec.provider, spec.region)?.minGib ?? 1;
  for (const kind of ["mysql", "postgres", "redis"] as const) {
    platform[kind].forEach((d, i) => {
      if (d.size < min) issue(ctx, ["platform", kind, i, "size"], `the smallest disk of ${spec.provider} in ${spec.region} is ${min} GiB; give '${d.name}' size: ${min} or more`);
    });
  }
  platform.convex.forEach((c, i) => {
    if (c.storage < min) issue(ctx, ["platform", "convex", i, "storage"], `the smallest disk of ${spec.provider} in ${spec.region} is ${min} GiB; give '${c.name}' storage: ${min} or more`);
  });
}

function checkPlatform(spec: Raw, ctx: Ctx): void {
  const platform = spec.platform;
  if (!platform) return;
  const named = (kind: "mysql" | "postgres" | "redis" | "convex") => platform[kind].map((d, i) => ({ name: d.name, path: ["platform", kind, i, "name"] }));
  const dbs = [...named("mysql"), ...named("postgres"), ...named("redis"), ...named("convex")];
  const names = new Set<string>();
  for (const db of dbs) {
    // All live in one namespace, with a service of their name.
    if (names.has(db.name)) issue(ctx, db.path, `database name '${db.name}' is used twice`);
    names.add(db.name);
  }
  if (dbs.length && !platform.storage) issue(ctx, ["platform", "storage"], "databases, Redis and Convex need storage: true for their disks");
  if (platform.storage && !diskOf(spec.provider, spec.region)) issue(ctx, ["platform", "storage"], "storage is only available on DigitalOcean, Vultr, Google Cloud and AWS for now");
  checkDiskSizes(spec, platform, ctx);
  const nodes = spec.pools.reduce((n, p) => n + p.count, 0);
  platform.postgres.forEach((db, i) => {
    if (db.instances > nodes) issue(ctx, ["platform", "postgres", i, "instances"], `${db.instances} instances need as many nodes outside the control plane, and the pools have ${nodes}`);
  });
}

/** An app names a Redis where it wants a database, or the other way round: caught here when the platform lists them. */
interface PlatformNames { redis: Set<string>; dbs: Set<string>; convex: Set<string> }

/** An app's database, redis and convex each name the right kind of platform piece. */
function checkAppLink(app: NonNullable<Raw["apps"]>[number], i: number, names: PlatformNames, ctx: Ctx): void {
  if (app.database && names.redis.has(app.database)) issue(ctx, ["apps", i, "database"], `'${app.database}' is a Redis: give it as redis: ${app.database}`);
  if (app.redis && names.dbs.has(app.redis)) issue(ctx, ["apps", i, "redis"], `'${app.redis}' is a database: give it as database: ${app.redis}`);
  if (app.convex && !names.convex.has(app.convex)) issue(ctx, ["apps", i, "convex"], `'${app.convex}' is not a Convex of platform.convex`);
}

function platformNames(spec: Raw): PlatformNames {
  const p = spec.platform;
  return {
    redis: new Set((p?.redis ?? []).map((r) => r.name)),
    dbs: new Set([...(p?.mysql ?? []), ...(p?.postgres ?? [])].map((d) => d.name)),
    convex: new Set((p?.convex ?? []).map((c) => c.name)),
  };
}

function checkAppLinks(spec: Raw, ctx: Ctx): void {
  const names = platformNames(spec);
  (spec.apps ?? []).forEach((app, i) => checkAppLink(app, i, names, ctx));
}

type ConvexItem = NonNullable<Raw["platform"]>["convex"][number];

/** The two public domains of a Convex, when given, come together, differ, and are not taken by an app or another Convex. */
function checkConvexDomains(c: ConvexItem, i: number, appDomains: Set<string>, seen: Set<string>, ctx: Ctx): void {
  const { cloudDomain: cloud, siteDomain: site } = c;
  if (!!cloud !== !!site) return issue(ctx, ["platform", "convex", i, cloud ? "siteDomain" : "cloudDomain"], "give cloudDomain and siteDomain together, or neither: clients need both the API and the HTTP actions origin");
  if (cloud && cloud === site) issue(ctx, ["platform", "convex", i, "siteDomain"], "cloudDomain and siteDomain must be different host names");
  for (const [field, d] of [["cloudDomain", cloud], ["siteDomain", site]] as const) {
    if (!d) continue;
    if (appDomains.has(d) || seen.has(d)) issue(ctx, ["platform", "convex", i, field], `domain '${d}' is already used by another app or Convex`);
    seen.add(d);
  }
}

/** Each Convex stores its data in a PostgreSQL database of the platform, and its domains are its own and free. */
function checkConvex(spec: Raw, ctx: Ctx): void {
  const platform = spec.platform;
  if (!platform) return;
  const pg = new Set(platform.postgres.map((d) => d.name));
  // Domains already taken by apps: a Convex cannot reuse one.
  const appDomains = new Set((spec.apps ?? []).flatMap((a) => domainsOf(a)));
  const seen = new Set<string>();
  platform.convex.forEach((c, i) => {
    if (!pg.has(c.postgres)) issue(ctx, ["platform", "convex", i, "postgres"], `'${c.postgres}' is not a PostgreSQL database of platform.postgres: Convex stores its data in one`);
    checkConvexDomains(c, i, appDomains, seen, ctx);
  });
}

const hasDomain = (spec: Raw): boolean => (spec.apps ?? []).some((a) => domainsOf(a).length > 0);

function checkStandby(spec: Raw, ctx: Ctx): void {
  const standby = spec.standby;
  if (!standby) return;
  const platform = spec.platform;
  const own = new Set(platform ? [...platform.mysql, ...platform.postgres, ...platform.redis].map((d) => d.name) : []);
  standby.databases.forEach((name, i) => {
    if (own.has(name)) issue(ctx, ["standby", "databases", i], `'${name}' is also in platform: a copy of the main cluster's cannot be created empty too`);
    if (standby.databases.indexOf(name) !== i) issue(ctx, ["standby", "databases", i], `'${name}' is listed twice`);
  });
  if (standby.databases.length && !platform?.storage) issue(ctx, ["standby"], "the copies of the databases need platform.storage: true for their disks");
  if (standby.traffic && !hasDomain(spec)) issue(ctx, ["standby", "traffic"], "no app has a domain to send visitors to");
}

function checkCold(spec: Raw, ctx: Ctx): void {
  if (spec.standby?.cold && spec.standby.traffic === "cloudflare") issue(ctx, ["standby", "traffic"], "a cold standby sends the visitors with the DNS of witnesses ({ witness: [...] }): Cloudflare's load balancer needs both clusters to exist");
}

/** The PostgreSQL and MySQL databases of the platform: the ones a pair can share. */
const copiable = (platform: Raw["platform"]): Set<string> => new Set(platform ? [...platform.mysql, ...platform.postgres].map((d) => d.name) : []);

function checkPair(spec: Raw, ctx: Ctx): void {
  const pair = spec.pair;
  if (!pair) return;
  if (spec.standby) issue(ctx, ["pair"], "give pair or standby, not both: with pair, which cluster stands by is read from the clusters");
  const own = copiable(spec.platform);
  pair.databases.forEach((name, i) => {
    if (!own.has(name)) issue(ctx, ["pair", "databases", i], `'${name}' is not a PostgreSQL or MySQL database of platform: both clusters of a pair list it there`);
    if (pair.databases.indexOf(name) !== i) issue(ctx, ["pair", "databases", i], `'${name}' is listed twice`);
  });
  if (pair.traffic && !hasDomain(spec)) issue(ctx, ["pair", "traffic"], "no app has a domain to send visitors to");
}

function checkPools(spec: Raw, ctx: Ctx): void {
  const seen = new Set<string>();
  spec.pools.forEach((pool, i) => {
    if (pool.name === "cp") issue(ctx, ["pools", i, "name"], "'cp' is reserved for the control plane");
    if (seen.has(pool.name)) issue(ctx, ["pools", i, "name"], `duplicate pool name '${pool.name}'`);
    seen.add(pool.name);
    if (!pool.autoscale) return;
    const { min, max } = pool.autoscale;
    if (min > max) issue(ctx, ["pools", i, "autoscale"], "min must not be greater than max");
    else if (pool.count < min || pool.count > max) issue(ctx, ["pools", i, "count"], `count must be between autoscale.min (${min}) and autoscale.max (${max})`);
  });
}

export const SpecSchema = SpecObject.superRefine((spec, ctx) => {
  for (const check of [checkInbound, checkApps, checkPlatform, checkAppLinks, checkConvex, checkStandby, checkCold, checkPair, checkPools, checkCache]) check(spec, ctx);
});

export type Spec = z.infer<typeof SpecSchema>;
export type Pool = Spec["pools"][number];
export type App = NonNullable<Spec["apps"]>[number];

export class SpecError extends Error {}

/** A missing field says "Required", as zod 3 did, instead of "expected string, received undefined". */
export const requiredError: z.core.$ZodErrorMap = (issue) => (issue.input === undefined ? "Required" : undefined);

export function parseSpec(text: string): Spec {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (err) {
    throw new SpecError(`Spec is not valid YAML: ${(err as Error).message}`);
  }
  const result = SpecSchema.safeParse(raw, { error: requiredError });
  if (!result.success) {
    const lines = result.error.issues.map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new SpecError(`Invalid spec:\n${lines.join("\n")}`);
  }
  return result.data;
}

export function stringifySpec(spec: Spec): string {
  return YAML.stringify(spec);
}

export interface Node {
  /** Identifier safe for OpenTofu resource names and Mermaid ids. */
  key: string;
  name: string;
  role: "controlplane" | "worker";
  /** Pool name, or "cp" for the control plane. */
  group: string;
  provider: Provider;
  region: string;
  size: Size;
  /** Kept out of its load balancer, during a rollout, because it is about to go down. */
  detached?: boolean;
}

export interface Lb {
  key: string;
  name: string;
  kind: "api" | "pool";
  group: string;
  provider: Provider;
  region: string;
  ports: { listen: number; target: number }[];
}

const ident = (s: string) => s.replace(/-/g, "_");

/** Builds the node at 1-based `index` of a group ("cp" or a pool name). */
export function makeNode(cluster: string, group: string, place: { provider: Provider; region: string }, index: number, size: Size): Node {
  return {
    key: `${ident(group)}_${index}`, name: `${cluster}-${group}-${index}`,
    role: group === "cp" ? "controlplane" : "worker", group,
    provider: place.provider, region: place.region, size,
  };
}

/** Node numbers that exist in each autoscaled pool, as recorded in the state. */
export type Members = Record<string, number[]>;

/**
 * The nodes of a cluster. A fixed pool has nodes 1..count. An autoscaled pool
 * has whatever nodes the autoscaler left it with, given by `members`; without
 * that (before the first deployment) it starts with 1..count.
 */
/**
 * An autoscaled pool never below its minimum: an apply cut short (seen on Vultr, a size out of stock
 * for a moment) leaves fewer machines than the pool may have, and the next plan must create the rest.
 */
function atLeast(indices: number[], min: number): number[] {
  const out = [...indices];
  for (let i = 1; out.length < min; i++) if (!out.includes(i)) out.push(i);
  return out.sort((a, b) => a - b);
}

export function expandNodes(spec: Spec, members: Members = {}): Node[] {
  const nodes: Node[] = [];
  for (let i = 1; i <= spec.controlPlane.count; i++) nodes.push(makeNode(spec.name, "cp", spec, i, spec.controlPlane.size));
  for (const pool of spec.pools) {
    const known = pool.autoscale ? members[pool.name] : undefined;
    const indices = known ? atLeast([...known].sort((a, b) => a - b), pool.autoscale!.min) : Array.from({ length: pool.count }, (_, k) => k + 1);
    for (const i of indices) nodes.push(makeNode(spec.name, pool.name, spec, i, pool.size));
  }
  return nodes;
}

/** Reads pool membership out of OpenTofu resource addresses such as `hcloud_server.web_3`. */
export function membersFromState(spec: Spec, addresses: string[]): Members {
  const members: Members = {};
  for (const pool of spec.pools.filter((p) => p.autoscale)) {
    const found = addresses.flatMap((address) => {
      const m = /^(hcloud_server|vultr_instance|digitalocean_droplet|google_compute_instance|aws_instance)\.(.+)_(\d+)$/.exec(address.trim());
      return m && m[2] === ident(pool.name) ? [Number(m[3])] : [];
    });
    members[pool.name] = found.sort((a, b) => a - b);
  }
  return members;
}

/** Stable identifier Kubernetes and the autoscaler use for a machine. */
export const providerId = (cluster: string, nodeName: string) => `stardust://${cluster}/${nodeName}`;

/** Google's TCP proxy load balancer only listens on a fixed set of ports, which does not include 6443. */
const API_LB_PORT: Partial<Record<Provider, number>> = { gcp: 443 };

export function expandLbs(spec: Spec): Lb[] {
  const lbs: Lb[] = [];
  const cp = spec.controlPlane;
  if (cp.count > 1) {
    lbs.push({
      key: "lb_api", name: `${spec.name}-api`, kind: "api", group: "cp",
      provider: spec.provider, region: spec.region, ports: [{ listen: API_LB_PORT[spec.provider] ?? 6443, target: 6443 }],
    });
  }
  for (const pool of spec.pools) {
    if (pool.loadBalancer && pool.count > 0) {
      lbs.push({
        key: `lb_${ident(pool.name)}`, name: `${spec.name}-${pool.name}`, kind: "pool", group: pool.name,
        provider: spec.provider, region: spec.region, ports: pool.loadBalancer.ports,
      });
    }
  }
  return lbs;
}
