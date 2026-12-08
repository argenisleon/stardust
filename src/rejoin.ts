import { replaceRefusal } from "./apply-guards.js";
import type { Kubectl } from "./ingress.js";
import { SpecError } from "./spec.js";

/**
 * Coming back after a failover: the old main cluster stands by for the one
 * that took over. Its databases still hold what they had then, and accept
 * writes, so they cannot simply start following. `failover` marks each
 * database it promoted with the cluster it took over from, and when; when
 * that cluster is applied with a standby section, its old databases are
 * deleted, disks included, and copied again from the new main one.
 */

const NS = "databases";
const inDb = ["-n", NS];
const CLUSTERS = "clusters.postgresql.cnpg.io";

/** On a database that failover promoted: the cluster it took over from, and when. */
export const TOOK_OVER = "stardust.dev/took-over-from";
export const TOOK_OVER_AT = "stardust.dev/took-over-at";

export interface Db {
  name: string;
  engine: "postgres" | "mysql";
}

export interface Mark {
  from: string;
  at: string;
}

/** Where each engine keeps a database: what is marked and what is deleted. */
const objectOf = (db: Db): [string, string] => (db.engine === "postgres" ? [CLUSTERS, db.name] : ["statefulset", db.name]);

/** Called by failover once every database is promoted. */
export async function markTakeover(run: Kubectl, dbs: Db[], from: string, now: Date = new Date()): Promise<void> {
  for (const db of dbs) await run(["annotate", ...objectOf(db), ...inDb, "--overwrite", `${TOOK_OVER}=${from}`, `${TOOK_OVER_AT}=${now.toISOString()}`]);
}

/** The annotations of a database, or undefined when there is none. */
async function notesOf(run: Kubectl, db: Db): Promise<Record<string, string> | undefined> {
  const raw = await run(["get", ...objectOf(db), ...inDb, "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) return undefined;
  return (JSON.parse(raw) as { metadata?: { annotations?: Record<string, string> } }).metadata?.annotations ?? {};
}

const markIn = (notes: Record<string, string> | undefined): Mark | undefined =>
  notes?.[TOOK_OVER] ? { from: notes[TOOK_OVER], at: notes[TOOK_OVER_AT] ?? "" } : undefined;

/**
 * Whether the main cluster's database took over from this one after this
 * one's last took over itself: a mark left by an earlier failover the other
 * way must not delete what is the main database now.
 */
export function supersedes(theirs: Mark | undefined, mine: Mark | undefined, cluster: string): boolean {
  if (theirs?.from !== cluster) return false;
  return !mine || theirs.at > mine.at;
}

/** Whether this database here accepts writes: an old main one, or one promoted here. */
async function writable(run: Kubectl, db: Db, notes: Record<string, string>): Promise<boolean> {
  if (db.engine === "postgres") return (await run(["get", ...objectOf(db), ...inDb, "-o", "jsonpath={.spec.replica.enabled}"])).trim() !== "true";
  // A copy a failover promoted accepts writes; one being made, not yet following, is still a copy: the copy goes on with it.
  if (notes["stardust.dev/promoted"] === "true") return true;
  return notes["stardust.dev/cloned"] !== "true" && !notes["stardust.dev/replica-of"];
}

/** The claims of a database's disks. */
async function claimsOf(run: Kubectl, db: Db): Promise<string[]> {
  if (db.engine === "mysql") return [`data-${db.name}-0`];
  const out = await run(["get", "pvc", ...inDb, "-l", `cnpg.io/cluster=${db.name}`, "-o", "jsonpath={.items[*].metadata.name}"]);
  return out.trim().split(/\s+/).filter(Boolean);
}

/** Deletes a database and its disks, which the storage class would otherwise keep, still charged. */
async function remove(run: Kubectl, db: Db): Promise<void> {
  const claims = await claimsOf(run, db);
  for (const claim of claims) {
    const volume = (await run(["get", "pvc", claim, ...inDb, "--ignore-not-found", "-o", "jsonpath={.spec.volumeName}"])).trim();
    if (volume) await run(["patch", "pv", volume, "--type=merge", "-p", JSON.stringify({ spec: { persistentVolumeReclaimPolicy: "Delete" } })]);
  }
  await run(["delete", ...objectOf(db), ...inDb, "--ignore-not-found", "--wait=true", "--timeout=10m"]);
  // PostgreSQL's claims go with their cluster; a statefulset leaves its own.
  if (claims.length) await run(["delete", "pvc", ...claims, ...inDb, "--ignore-not-found", "--wait=true", "--timeout=10m"]);
}

/**
 * The databases here that the main cluster took over from this one in a
 * failover: the ones a standby deletes before copying them again. Reads only.
 * Those that accept writes without that mark are not among them, and the copy
 * refuses them.
 */
export async function retired(cluster: string, run: Kubectl, main: { name: string; run: Kubectl }, dbs: Db[]): Promise<Db[]> {
  const out: Db[] = [];
  for (const db of dbs) {
    const notes = await notesOf(run, db);
    if (!notes || !(await writable(run, db, notes))) continue;
    if (supersedes(markIn(await notesOf(main.run, db)), markIn(notes), cluster)) out.push(db);
  }
  return out;
}

/**
 * Before a standby's copies are made: deletes those databases, disks included.
 * Only when `allowed` (apply's --replace-databases): what this cluster wrote
 * after the failover goes with them, so without it nothing is deleted and it
 * says what would be.
 */
export async function replaceRetired(cluster: string, run: Kubectl, main: { name: string; run: Kubectl }, dbs: Db[], log: (message: string) => void, allowed: boolean): Promise<string[]> {
  const old = await retired(cluster, run, main, dbs);
  if (old.length && !allowed) throw new SpecError(replaceRefusal(cluster, main.name, old.map((d) => `'${d.name}'`), true));
  const lines: string[] = [];
  for (const db of old) {
    log(`Deleting '${db.name}', which '${main.name}' took over from this cluster, to copy it again from there`);
    await remove(run, db);
    lines.push(`'${db.name}': the copy from before the failover was deleted, disks included.`);
  }
  return lines;
}
