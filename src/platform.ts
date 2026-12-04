import { backupConfig, type BackupConfig } from "./backup.js";
import type { Kubectl } from "./ingress.js";
import { SpecError, type Spec } from "./spec.js";
import { installStorage, storageToken } from "./storage.js";

/**
 * The `platform` section of the spec: what `apply` installs after the machines
 * and before the apps, in this order: volumes, MySQL, PostgreSQL. Each step can
 * run again. Databases are created once; one that leaves the spec is kept, and
 * `apply` says so: deleting data is never a side effect of editing the file.
 */

const NS = "databases";

export interface PlatformOptions {
  dir: string;
  log?: (message: string) => void;
  env?: Record<string, string | undefined>;
}

const ofKind = async (run: Kubectl, kind: string, namespace: string, label?: string): Promise<string[]> => {
  const raw = await run(["get", kind, "-n", namespace, ...(label ? ["-l", label] : []), "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) return [];
  return ((JSON.parse(raw) as { items?: { metadata: { name: string } }[] }).items ?? []).map((i) => i.metadata.name);
};

/** The databases of the cluster, by engine. Empty lists when an engine is not installed. */
async function existing(run: Kubectl): Promise<{ mysql: string[]; postgres: string[] }> {
  const crd = (await run(["get", "crd", "clusters.postgresql.cnpg.io", "--ignore-not-found", "-o", "name"])).trim();
  return {
    mysql: await ofKind(run, "statefulsets", NS, "stardust.dev/mysql"),
    postgres: crd ? await ofKind(run, "clusters.postgresql.cnpg.io", NS) : [],
  };
}

/** Variables it needs, checked before anything changes. */
export function platformNeeds(spec: Spec, env: Record<string, string | undefined> = process.env): BackupConfig | undefined {
  const p = spec.platform;
  if (!p) return undefined;
  // The same check as the storage command.
  if (p.storage) storageToken(spec, env);
  if (!p.mysql.length && !p.postgres.length) return undefined;
  const config = backupConfig(env);
  if (!config) throw new SpecError("The databases of platform need the STARDUST_BACKUP_ variables for their backups; see docs/postgresql.md.");
  return config;
}

/** What `apply` would install, for `plan` and `platform` without --yes. */
export function describePlatform(spec: Spec): string[] {
  const p = spec.platform;
  if (!p) return [];
  return [
    ...(p.storage ? ["volumes on DigitalOcean disks"] : []),
    ...p.mysql.map((d) => `MySQL '${d.name}' (${d.size} GiB)`),
    ...p.postgres.map((d) => `PostgreSQL '${d.name}' (${d.instances} x ${d.size} GiB)`),
  ];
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
  // Both engines keep how to reach a database in <name>-app: a name of the other engine is refused before anything changes.
  for (const db of p.mysql) if (before.postgres.includes(db.name)) throw new SpecError(`'${db.name}' is a PostgreSQL database in this cluster; give the MySQL one another name.`);
  for (const db of p.postgres) if (before.mysql.includes(db.name)) throw new SpecError(`'${db.name}' is a MySQL database in this cluster; give the PostgreSQL one another name.`);

  if (p.storage) {
    log("Installing volumes");
    await installStorage(spec, opts.dir, run, env);
    lines.push("Volumes: ready.");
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
    if (!(await run(["get", "deployment", "barman-cloud", "-n", pg.POSTGRES.operatorNamespace, "--ignore-not-found", "-o", "name"])).trim()) {
      log("Installing PostgreSQL");
      await pg.installPostgres(spec, config!, run, { log });
    }
    for (const db of p.postgres) {
      if (before.postgres.includes(db.name)) {
        lines.push(`PostgreSQL '${db.name}': already there.`);
        continue;
      }
      log(`Creating PostgreSQL '${db.name}'`);
      await pg.createDatabase(spec, { name: db.name, size: db.size, instances: db.instances }, run, { log });
      lines.push(`PostgreSQL '${db.name}': created, ${db.instances} x ${db.size} GiB.`);
    }
  }
  // Never deleted here: removing a line of the spec must not remove data.
  const wanted = new Set([...p.mysql, ...p.postgres].map((d) => d.name));
  const kept = [...before.mysql.map((n) => `MySQL '${n}'`), ...before.postgres.map((n) => `PostgreSQL '${n}'`)].filter((d) => !wanted.has(d.split("'")[1]!));
  if (kept.length) lines.push(`Kept, though the spec does not list them: ${kept.join(", ")}. Delete them by hand if they are no longer needed.`);
  return lines;
}
