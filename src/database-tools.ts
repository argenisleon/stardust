import { backupConfig, type BackupConfig } from "./backup.js";
import * as engine from "./engine.js";
import type { Kubectl } from "./ingress.js";
import { saveReview, takeReview } from "./reviewed.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * The databases of a running cluster: list what can be recovered, save a copy
 * now, and restore a copy into a new database. The command line restores with
 * --yes and the MCP server in two steps with an id (reviewed.ts); both go
 * through here. A restore never writes over a database. Creating
 * databases is the platform section (platform_plan), and replicas in another
 * cluster are its standby section.
 */

export type Engine = "postgres" | "mysql";

export interface RestoreArgs {
  engine: Engine;
  /** The new database. */
  name: string;
  /** The database whose copies are used. */
  from: string;
  fromCluster?: string;
  /** The newest copy from before this moment; without it, the newest. */
  at?: string;
  size?: number;
  /** PostgreSQL only. */
  instances?: number;
}

function storage(): BackupConfig {
  const found = backupConfig();
  if (!found) throw new SpecError("The databases keep their copies in the backup storage: save the STARDUST_BACKUP_ variables with credentials first (requirements lists them).");
  return found;
}

async function deployed(spec: Spec): Promise<{ dir: string; applied: Spec; run: Kubectl }> {
  const dir = engine.workdir(spec);
  const applied = await engine.loadApplied(dir);
  if (!applied) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Deploy it first with plan and apply.`);
  return { dir, applied, run: (args, stdin) => engine.kubectl(dir, args, stdin) };
}

/** The copies of the databases of a cluster that can be recovered. */
export async function listBackups(spec: Spec, which: Engine, fromCluster?: string): Promise<string> {
  const cluster = fromCluster ?? spec.name;
  const found = which === "postgres"
    ? await (await import("./postgres.js")).listArchives(storage(), cluster)
    : await (await import("./mysql.js")).listDumps(storage(), cluster);
  const kind = which === "postgres" ? "PostgreSQL" : "MySQL";
  const what = which === "postgres"
    ? `PostgreSQL archives of cluster '${cluster}', one per database since it was created: its full copies and every change, so a restore (from: the database, at: a moment) reaches any moment of it`
    : `MySQL copies of cluster '${cluster}'`;
  return found.length ? `${what}:\n${found.join("\n")}` :`Cluster '${cluster}' has no ${kind} copies in the backup storage.`;
}

/** Saves a full copy of a database now, besides the continuous (PostgreSQL) or daily (MySQL) ones. */
export async function backupNow(spec: Spec, which: Engine, name: string): Promise<string> {
  const { run } = await deployed(spec);
  return which === "postgres"
    ? (await import("./postgres.js")).backupDatabase(name, run)
    : (await import("./mysql.js")).backupDatabase(name, run);
}

function database(args: RestoreArgs) {
  return { name: args.name, size: args.size ?? 10, instances: args.engine === "postgres" ? (args.instances ?? 2) : 1 };
}

/** What a restore would create and cost. */
export async function describeRestore(spec: Spec, args: RestoreArgs): Promise<string[]> {
  const { applied } = await deployed(spec);
  storage();
  const db = database(args);
  if (args.engine === "postgres") (await import("./postgres.js")).checkDatabase(applied, db);
  else (await import("./mysql.js")).checkDatabase(db);
  const { POSTGRES } = await import("./postgres.js");
  const from = `'${args.from}'${args.fromCluster ? ` of cluster '${args.fromCluster}'` : ""}`;
  return [
    `Would create ${args.engine === "postgres" ? "PostgreSQL" : "MySQL"} database '${db.name}' in cluster '${spec.name}' with the data of ${from}, ${args.at ? `as it was before ${args.at}` : "from its newest copy"}.`,
    `${db.instances} instance(s) with a disk of ${db.size} GiB each, about ${(db.size * db.instances * POSTGRES.usdPerGib).toFixed(2)} USD per month. No database is written over.`,
  ];
}

export async function previewRestore(spec: Spec, args: RestoreArgs): Promise<string> {
  const lines = await describeRestore(spec, args);
  lines.push(`To do it, call database_restore with the id ${await saveReview(engine.workdir(spec), "database_restore", args)}, valid for 15 minutes, after the user approves.`);
  return lines.join("\n");
}

/** Restores now, without a review: what the command line does with --yes. */
export async function restoreNow(spec: Spec, args: RestoreArgs, log?: (m: string) => void): Promise<string> {
  const { applied, run } = await deployed(spec);
  const opts = log ? { log } : {};
  const db = database(args);
  const req = { ...db, from: args.from, ...(args.fromCluster ? { fromCluster: args.fromCluster } : {}), ...(args.at ? { at: args.at } : {}) };
  return args.engine === "postgres"
    ? (await import("./postgres.js")).restoreDatabase(applied, storage(), req, run, opts)
    : (await import("./mysql.js")).restoreDatabase(applied, storage(), req, run, opts);
}

export async function restore(spec: Spec, args: RestoreArgs, id: string): Promise<string> {
  const { dir } = await deployed(spec);
  await takeReview(dir, "database_restore", id, args);
  const done = await restoreNow(spec, args);
  // In place of the hint of the command line, the one with the tools of the agent.
  const lines = done.split("\n").filter((l) => !l.includes("on the app in the spec"));
  lines.push(`To use it, set database: ${args.name} on the app in the spec and add it to the platform section, then apps_plan and apps_apply.`);
  return lines.join("\n");
}
