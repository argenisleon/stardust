import { CATALOG } from "./catalog.js";
import { backupConfig, type BackupConfig } from "./backup.js";
import type { Kubectl } from "./ingress.js";
import { SpecError, type Spec } from "./spec.js";
import type { PostgresParts } from "./postgres.js";
import { AT_ONCE, numbered, once, planSteps, runPlan, type Step } from "./steps.js";
import { installStorage, storageToken } from "./storage.js";

/**
 * The `platform` section of the spec: what `apply` installs after the machines
 * and before the apps, as steps (steps.ts) in this order: volumes, MySQL, PostgreSQL, Redis,
 * telemetry. Each step can run again. Databases are created once; one that leaves the spec is kept, and
 * `apply` says so: deleting data is never a side effect of editing the file.
 */

const NS = "databases";

export interface PlatformOptions {
  dir: string;
  log?: (message: string) => void;
  env?: Record<string, string | undefined>;
  /** The folder of the spec, which the path to the witness of telemetry starts from. */
  baseDir?: string;
  /** For the Let's Encrypt issuer a published Convex needs. */
  email?: string;
}

const ofKind = async (run: Kubectl, kind: string, namespace: string, label?: string): Promise<string[]> => {
  const raw = await run(["get", kind, "-n", namespace, ...(label ? ["-l", label] : []), "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) return [];
  return ((JSON.parse(raw) as { items?: { metadata: { name: string } }[] }).items ?? []).map((i) => i.metadata.name);
};

type Existing = { mysql: string[]; postgres: string[]; redis: string[]; convex: string[] };
type Redis = NonNullable<Spec["platform"]>["redis"][number];
type ConvexSpec = NonNullable<Spec["platform"]>["convex"][number];
type Engine = keyof Existing;
const ENGINES: Record<Engine, string> = { mysql: "MySQL", postgres: "PostgreSQL", redis: "Redis", convex: "Convex" };

/** The databases of the cluster, by engine. Empty lists when an engine is not installed. */
async function existing(run: Kubectl): Promise<Existing> {
  const crd = (await run(["get", "crd", "clusters.postgresql.cnpg.io", "--ignore-not-found", "-o", "name"])).trim();
  return {
    mysql: await ofKind(run, "statefulsets", NS, "stardust.dev/mysql"),
    postgres: crd ? await ofKind(run, "clusters.postgresql.cnpg.io", NS) : [],
    redis: await ofKind(run, "statefulsets", NS, "stardust.dev/redis"),
    convex: await ofKind(run, "statefulsets", NS, "stardust.dev/convex"),
  };
}

/** A name the spec gives to one engine, taken in the cluster by another, is refused before anything changes. */
function checkNames(spec: Spec, before: Existing): void {
  const p = spec.platform!;
  for (const engine of Object.keys(ENGINES) as Engine[]) {
    for (const { name } of p[engine]) {
      const other = (Object.keys(ENGINES) as Engine[]).find((e) => e !== engine && before[e].includes(name));
      if (other) throw new SpecError(`'${name}' is a ${ENGINES[other]} database in this cluster; give the ${ENGINES[engine]} one another name.`);
    }
  }
}

async function applyRedis(r: Redis, before: Existing, run: Kubectl, log: (message: string) => void): Promise<string[]> {
  const { createRedis, resizeRedis } = await import("./redis.js");
  // Its memory follows the spec: the way out when a queue fills up. Its disk does not.
  if (before.redis.includes(r.name)) return [await resizeRedis(r, run, { log })];
  await createRedis(r, run, { log });
  return [`Redis '${r.name}': created, ${r.memory} of memory, ${r.size} GiB of disk.`];
}

async function applyConvex(c: ConvexSpec, spec: Spec, before: Existing, run: Kubectl, log: (message: string) => void, email?: string): Promise<string[]> {
  const { createConvex, resizeConvex } = await import("./convex.js");
  // Its memory and published origins follow the spec; its disk and database do not.
  if (before.convex.includes(c.name)) return [await resizeConvex(c, run, { log })];
  await createConvex(c, run, { log, email });
  const warnings = c.cloudDomain ? (await import("./ingress.js")).ingressWarnings(spec).map((w) => `Warning: ${w}`) : [];
  const where = c.cloudDomain ? `published at https://${c.cloudDomain} (API) and https://${c.siteDomain} (HTTP actions)` : "reachable inside the cluster only";
  return [
    `Convex '${c.name}': created, ${c.memory} of memory, ${c.storage} GiB of disk, data in PostgreSQL '${c.postgres}', ${where}.`,
    "An app of this cluster reaches it with convex: " + c.name + " in the spec (it gets CONVEX_URL and the admin key).",
    "Its URL and admin key, for CI that runs `npx convex deploy` from outside:",
    `  kubectl -n ${NS} get secret ${c.name}-convex -o jsonpath='{.data.url}' | base64 -d`,
    `  kubectl -n ${NS} get secret ${c.name}-convex -o jsonpath='{.data.adminKey}' | base64 -d`,
    `Its dashboard, inside the cluster only: kubectl -n ${NS} port-forward svc/${c.name}-dashboard 6791:6791 (then open http://127.0.0.1:6791).`,
    ...(c.cloudDomain ? [`Point ${c.cloudDomain} and ${c.siteDomain} at the cluster's load balancer for its certificates to be issued.`] : []),
    ...warnings,
  ];
}

/** Variables it needs, checked before anything changes. */
export function platformNeeds(spec: Spec, env: Record<string, string | undefined> = process.env): BackupConfig | undefined {
  const p = spec.platform;
  if (!p) return undefined;
  // The same check as the storage command.
  if (p.storage) storageToken(spec, env);
  if (p.telemetry && !env.STARDUST_BACKUP_PASSWORD?.trim()) throw new SpecError("Telemetry needs STARDUST_BACKUP_PASSWORD: the key the cluster sends its metrics with comes from it, as the witness's.");
  if (!p.mysql.length && !p.postgres.length) return undefined;
  const config = backupConfig(env);
  if (!config) throw new SpecError("The databases of platform need the STARDUST_BACKUP_ variables for their backups; see docs/postgresql.md.");
  return config;
}

function describeTelemetry(t: NonNullable<NonNullable<Spec["platform"]>["telemetry"]>): string {
  const extra = [
    t.metricsPorts ? "every container port named metrics" : "",
    t.exporters ? "an exporter for each MySQL and Redis, kept by a watcher as they come and go" : "",
    t.logs ? "the logs of every pod, with secrets taken out, when the witness keeps logs" : "",
  ].filter(Boolean);
  return `telemetry: metrics of the nodes, pods, PostgreSQL and the apps that ask for it${extra.length ? `, ${extra.join(", ")}` : ""}, sent to the witness of ${t.witness}`;
}

/** What `apply` would install, for `plan` and `platform` without --yes. */
export function describePlatform(spec: Spec): string[] {
  const p = spec.platform;
  if (!p) return [];
  return [
    ...(p.storage ? [`volumes on ${CATALOG.providers[spec.provider].label} disks`] : []),
    ...p.mysql.map((d) => `MySQL '${d.name}' (${d.size} GiB)`),
    ...p.postgres.map((d) => `PostgreSQL '${d.name}' (${d.instances} x ${d.size} GiB)`),
    ...p.redis.map((r) => `Redis '${r.name}' (${r.memory} of memory, ${r.size} GiB of disk)`),
    ...p.convex.map((c) => `Convex '${c.name}' (${c.memory} of memory, ${c.storage} GiB of disk, in PostgreSQL '${c.postgres}'${c.cloudDomain ? `, at https://${c.cloudDomain}` : ""})`),
    ...(p.telemetry ? [describeTelemetry(p.telemetry)] : []),
  ];
}

/** Telemetry as the spec says: installed and kept up to date, or taken out. */
async function telemetryStep(spec: Spec, run: Kubectl, opts: PlatformOptions, env: Record<string, string | undefined>): Promise<string[]> {
  const t = await import("./telemetry.js");
  if (!spec.platform?.telemetry) return t.removeTelemetry(run);
  if (!opts.baseDir) throw new SpecError("Telemetry reads the witness's spec from the folder of the cluster's: give the spec file (specFile), not its text.");
  const w = await t.telemetryWitness(spec, opts.baseDir);
  const { witnessEndpoint } = await import("./witness/index.js");
  const endpoint = await witnessEndpoint(w);
  return t.installTelemetry(spec, w, run, { endpoint, password: env.STARDUST_BACKUP_PASSWORD!.trim(), log: opts.log });
}

/** Never deleted here: removing a line of the spec must not remove data. */
function keptNote(spec: Spec, before: Existing): string[] {
  const p = spec.platform!;
  // The copies a standby keeps are its standby section's (the old main's own are replaced there).
  const wanted = new Set([...p.mysql, ...p.postgres, ...p.redis, ...p.convex].map((d) => d.name).concat(spec.standby?.databases ?? []));
  const kept = (Object.keys(ENGINES) as Engine[]).flatMap((e) => before[e].map((n) => `${ENGINES[e]} '${n}'`)).filter((d) => !wanted.has(d.split("'")[1]!));
  return kept.length ? [`Kept, though the spec does not list them: ${kept.join(", ")}. Delete them by hand if they are no longer needed.`] : [];
}

/** What the steps of the platform share. `start` checks and reads the cluster once, before anything changes. */
interface Shared {
  spec: Spec;
  run: Kubectl;
  log: (message: string) => void;
  start: () => Promise<{ config: BackupConfig | undefined; before: Existing }>;
  /** The step of the volumes, when the spec has it: what every database needs. */
  disks: string[];
  /** For the Let's Encrypt issuer a published Convex needs. */
  email?: string;
}

/** In the title of a database's step: its slow queries go to its logs (slow-queries.ts). */
const slowNote = (seconds: number | undefined): string => (seconds ? `, queries slower than ${seconds} s to its logs` : "");

function mysqlSteps({ spec, run, log, start, disks }: Shared): Step[] {
  const dbs = spec.platform!.mysql;
  if (!dbs.length) return [];
  return [
    {
      id: "mysql", title: "MySQL: what its databases share, with where their backups go", needs: disks,
      run: async () => {
        const { config } = await start();
        await (await import("./mysql.js")).installMysql(spec, config!, run);
        return [];
      },
    },
    ...dbs.map((db): Step => ({
      id: `mysql:${db.name}`, title: `MySQL '${db.name}' (${db.size} GiB${slowNote(db.slowQueries)})`, needs: ["mysql", ...disks],
      run: async () => {
        const { before } = await start();
        const mysql = await import("./mysql.js");
        if (before.mysql.includes(db.name)) {
          const { keepMysqlSlow } = await import("./slow-queries.js");
          const changed = [await mysql.keepSchedule(db, run), await keepMysqlSlow(db, mysql.MYSQL.image, run)].filter((l): l is string => Boolean(l));
          return changed.length ? changed : [`MySQL '${db.name}': already there.`];
        }
        log(`Creating MySQL '${db.name}'`);
        await mysql.createDatabase({ name: db.name, size: db.size, backups: db.backups, slowQueries: db.slowQueries }, run, { log });
        return [`MySQL '${db.name}': created, ${db.size} GiB${db.backups === "hourly" ? ", dumped every hour" : ""}${db.slowQueries ? `, queries slower than ${db.slowQueries} s in its logs` : ""}.`];
      },
    })),
  ];
}

function postgresSteps({ spec, run, log, start, disks }: Shared): Step[] {
  const dbs = spec.platform!.postgres;
  if (!dbs.length) return [];
  // Nothing to install when it is there whole. Its checks and downloads come before its first part changes anything.
  const install = once(async () => {
    const { config } = await start();
    const pg = await import("./postgres.js");
    if (await pg.postgresInstalled(run)) return undefined;
    log("Installing PostgreSQL");
    return pg.preparePostgres(spec, config!, run, { log, disksComing: disks.length > 0 });
  });
  const part = (id: string, title: string, needs: string[], which: keyof PostgresParts): Step => ({
    id, title, needs,
    run: async () => {
      await (await install())?.[which]();
      return [];
    },
  });
  return [
    // It runs while the disks are installed: only the databases need them.
    part("cert-manager", "cert-manager, for the certificates PostgreSQL uses inside the cluster", [], "certManager"),
    part("cloudnative-pg", "CloudNativePG, the PostgreSQL operator", ["cert-manager"], "operator"),
    part("postgres-backups", "The backups plugin of PostgreSQL", ["cloudnative-pg"], "plugin"),
    ...dbs.map((db): Step => ({
      id: `postgres:${db.name}`, title: `PostgreSQL '${db.name}' (${db.instances} x ${db.size} GiB${slowNote(db.slowQueries)})`, needs: ["postgres-backups", ...disks],
      run: async () => {
        const { before } = await start();
        const pg = await import("./postgres.js");
        const wanted = { name: db.name, size: db.size, instances: db.instances, slowQueries: db.slowQueries };
        // Its instances follow the spec; its disk does not.
        if (before.postgres.includes(db.name)) {
          const slow = await (await import("./slow-queries.js")).keepPostgresSlow(wanted, run);
          return [await pg.scaleDatabase(spec, wanted, run, { log }), ...(slow ? [slow] : []), ...(await pg.ensureBackedUp(db.name, run, { log }))];
        }
        log(`Creating PostgreSQL '${db.name}'`);
        await pg.createDatabase(spec, wanted, run, { log });
        return [`PostgreSQL '${db.name}': created, ${db.instances} x ${db.size} GiB.`];
      },
    })),
  ];
}

const redisSteps = ({ spec, run, log, start, disks }: Shared): Step[] =>
  spec.platform!.redis.map((r) => ({
    id: `redis:${r.name}`, title: `Redis '${r.name}' (${r.memory} of memory, ${r.size} GiB of disk)`, needs: disks,
    run: async () => applyRedis(r, (await start()).before, run, log),
  }));

// After its PostgreSQL database, which stores Convex's data and which Convex's own step creates inside.
const convexSteps = ({ spec, run, log, start, disks, email }: Shared): Step[] =>
  spec.platform!.convex.map((c) => ({
    id: `convex:${c.name}`,
    title: `Convex '${c.name}' (${c.memory} of memory, ${c.storage} GiB of disk, in PostgreSQL '${c.postgres}')`,
    needs: [`postgres:${c.postgres}`, ...disks],
    run: async () => applyConvex(c, spec, (await start()).before, run, log, email),
  }));

/**
 * The platform as steps, listed in the order they start; those that do not
 * need each other run at once. Building them reads and changes nothing; each step waits until
 * what it installs is ready.
 */
export function platformSteps(spec: Spec, run: Kubectl, opts: PlatformOptions): Step[] {
  const p = spec.platform;
  if (!p) return [];
  const log = opts.log ?? (() => {});
  const env = opts.env ?? process.env;
  const start = once(async () => {
    const config = platformNeeds(spec, env);
    const before = await existing(run);
    checkNames(spec, before);
    return { config, before };
  });
  const shared: Shared = { spec, run, log, start, disks: p.storage ? ["storage"] : [], email: opts.email };
  const storage: Step = {
    id: "storage", title: `Volumes on ${CATALOG.providers[spec.provider].label} disks`, needs: [],
    run: async () => {
      await start();
      log("Installing volumes");
      const said = await installStorage(spec, opts.dir, run, env);
      // What is left for the user, as the Access Control of Vultr, comes after the first line.
      return [["Volumes: ready.", ...said.split("\n").slice(1)].join(" ")];
    },
  };
  const databases = [...mysqlSteps(shared), ...postgresSteps(shared), ...redisSteps(shared), ...convexSteps(shared)];
  const telemetry: Step = {
    id: "telemetry",
    title: p.telemetry ? `T${describeTelemetry(p.telemetry).slice(1)}` : "No telemetry: taken out, if the cluster had it",
    // After the databases, so each gets its exporter.
    needs: databases.map((s) => s.id).filter((id) => id.includes(":")),
    // The last step of the platform, so it also says what was kept.
    run: async () => {
      const { before } = await start();
      return [...(await telemetryStep(spec, run, opts, env)), ...keptNote(spec, before)];
    },
  };
  return [...(p.storage ? [storage] : []), ...databases, telemetry];
}

/** What `apply` would install, as the numbered steps it runs: for `platform` without --yes. */
export function platformPlan(spec: Spec): string[] {
  return numbered(planSteps(platformSteps(spec, async () => "", { dir: "" })).steps);
}

/** Installs what the spec asks for and is missing. Returns one line per piece. */
export async function applyPlatform(spec: Spec, run: Kubectl, opts: PlatformOptions): Promise<string[]> {
  // A step that fails stops what needs it; the others go on.
  const results = await runPlan(planSteps(platformSteps(spec, run, opts)), { concurrency: AT_ONCE });
  const failed = results.find((r) => r.status === "failed");
  if (failed) throw failed.error!;
  return results.flatMap((r) => r.lines);
}

