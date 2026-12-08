import { CATALOG } from "./catalog.js";
import { backupConfig, type BackupConfig } from "./backup.js";
import type { Kubectl } from "./ingress.js";
import { SpecError, type Spec } from "./spec.js";
import { installStorage, storageToken } from "./storage.js";

/**
 * The `platform` section of the spec: what `apply` installs after the machines
 * and before the apps, in this order: volumes, MySQL, PostgreSQL, Redis, telemetry. Each step can
 * run again. Databases are created once; one that leaves the spec is kept, and
 * `apply` says so: deleting data is never a side effect of editing the file.
 */

const NS = "databases";

export interface PlatformOptions {
  dir: string;
  log?: (message: string) => void;
  env?: Record<string, string | undefined>;
  /** The folder of the spec, which the path to the witness of telemetry starts from. */
  baseDir?: string;
}

const ofKind = async (run: Kubectl, kind: string, namespace: string, label?: string): Promise<string[]> => {
  const raw = await run(["get", kind, "-n", namespace, ...(label ? ["-l", label] : []), "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) return [];
  return ((JSON.parse(raw) as { items?: { metadata: { name: string } }[] }).items ?? []).map((i) => i.metadata.name);
};

type Existing = { mysql: string[]; postgres: string[]; redis: string[] };
type Engine = keyof Existing;
const ENGINES: Record<Engine, string> = { mysql: "MySQL", postgres: "PostgreSQL", redis: "Redis" };

/** The databases of the cluster, by engine. Empty lists when an engine is not installed. */
async function existing(run: Kubectl): Promise<Existing> {
  const crd = (await run(["get", "crd", "clusters.postgresql.cnpg.io", "--ignore-not-found", "-o", "name"])).trim();
  return {
    mysql: await ofKind(run, "statefulsets", NS, "stardust.dev/mysql"),
    postgres: crd ? await ofKind(run, "clusters.postgresql.cnpg.io", NS) : [],
    redis: await ofKind(run, "statefulsets", NS, "stardust.dev/redis"),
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

async function applyRedis(spec: Spec, before: Existing, run: Kubectl, log: (message: string) => void): Promise<string[]> {
  const { createRedis, resizeRedis } = await import("./redis.js");
  const lines: string[] = [];
  for (const r of spec.platform!.redis) {
    // Its memory follows the spec: the way out when a queue fills up. Its disk does not.
    if (before.redis.includes(r.name)) {
      lines.push(await resizeRedis(r, run, { log }));
      continue;
    }
    await createRedis(r, run, { log });
    lines.push(`Redis '${r.name}': created, ${r.memory} of memory, ${r.size} GiB of disk.`);
  }
  return lines;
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

/** Installs what the spec asks for and is missing. Returns one line per piece. */
export async function applyPlatform(spec: Spec, run: Kubectl, opts: PlatformOptions): Promise<string[]> {
  const p = spec.platform;
  if (!p) return [];
  const log = opts.log ?? (() => {});
  const env = opts.env ?? process.env;
  const config = platformNeeds(spec, env);
  const lines: string[] = [];
  const before = await existing(run);
  checkNames(spec, before);

  if (p.storage) {
    log("Installing volumes");
    const said = await installStorage(spec, opts.dir, run, env);
    // What is left for the user, as the Access Control of Vultr, comes after the first line.
    lines.push(["Volumes: ready.", ...said.split("\n").slice(1)].join(" "));
  }
  if (p.mysql.length) {
    const my = await import("./mysql.js");
    await my.installMysql(spec, config!, run);
    for (const db of p.mysql) {
      if (before.mysql.includes(db.name)) {
        lines.push(`MySQL '${db.name}': already there.`);
        continue;
      }
      log(`Creating MySQL '${db.name}'`);
      await my.createDatabase({ name: db.name, size: db.size }, run, { log });
      lines.push(`MySQL '${db.name}': created, ${db.size} GiB.`);
    }
  }
  if (p.postgres.length) {
    const pg = await import("./postgres.js");
    await pg.ensurePostgres(spec, config!, run, log);
    for (const db of p.postgres) {
      if (before.postgres.includes(db.name)) {
        // Its instances follow the spec; its disk does not.
        lines.push(await pg.scaleDatabase(spec, { name: db.name, size: db.size, instances: db.instances }, run, { log }));
        continue;
      }
      log(`Creating PostgreSQL '${db.name}'`);
      await pg.createDatabase(spec, { name: db.name, size: db.size, instances: db.instances }, run, { log });
      lines.push(`PostgreSQL '${db.name}': created, ${db.instances} x ${db.size} GiB.`);
    }
  }
  if (p.redis.length) lines.push(...(await applyRedis(spec, before, run, log)));
  // After the databases, so each gets its exporter.
  lines.push(...(await telemetryStep(spec, run, opts, env)));
  // Never deleted here: removing a line of the spec must not remove data.
  // The copies a standby keeps are its standby section's (the old main's own are replaced there).
  const wanted = new Set([...p.mysql, ...p.postgres, ...p.redis].map((d) => d.name).concat(spec.standby?.databases ?? []));
  const kept = (Object.keys(ENGINES) as Engine[]).flatMap((e) => before[e].map((n) => `${ENGINES[e]} '${n}'`)).filter((d) => !wanted.has(d.split("'")[1]!));
  if (kept.length) lines.push(`Kept, though the spec does not list them: ${kept.join(", ")}. Delete them by hand if they are no longer needed.`);
  return lines;
}
