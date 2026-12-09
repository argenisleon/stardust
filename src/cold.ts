import type { BackupConfig } from "./backup.js";
import type { Kubectl } from "./ingress.js";
import { listNewest } from "./s3.js";
import { domainsOf, SpecError, type Spec } from "./spec.js";
import { databasesOf, readMain } from "./standby.js";

/**
 * A cold standby (standby.cold in the spec): a cluster in another cloud that
 * does not exist until it is needed, so it costs nothing while it waits. The
 * main cluster's backups, in a bucket outside its cloud, are what it is made
 * from: `activate` (plan and apply of this spec, on purpose) creates the
 * cluster, restores each database from the newest backup, starts every app
 * and sends the visitors here.
 *
 * Against a warm standby (standby.ts): minutes more to serve, since the
 * machines and the databases are created then, and what changed after the
 * last backup is lost (up to a minute for PostgreSQL, up to the last dump for
 * MySQL). When the main cluster still answers, its apps are stopped and a last
 * backup is saved first, so then nothing is lost.
 */

type Log = (message: string) => void;
type Database = ReturnType<typeof databasesOf>[number];

const inDb = ["-n", "databases"];

/** A spec of a cold standby, which plan refuses without activate. */
export const isCold = (spec: Spec): boolean => !!spec.standby?.cold;

/** Why plan refuses a cold standby when it was not asked to activate it. */
export function coldRefusal(spec: Spec): string {
  return [
    `Cluster '${spec.name}' is a cold standby of the cluster of ${spec.standby!.of}: it is created only when it is activated.`,
    "Activating it creates its machines, restores its databases from the main cluster's newest backups, stops the main cluster's apps if it answers, starts these and sends the visitors here.",
    "To do that, use activate_plan (plan --activate from the command line). To see whether it is ready, standby_ready (standby-ready).",
  ].join("\n");
}

/** What the main cluster runs as, from this computer: undefined when it is not deployed from here. */
interface MainHere {
  spec: Spec;
  dir: string;
  run: Kubectl;
}

async function mainHere(spec: Spec, baseDir: string): Promise<{ main: Spec; here?: MainHere }> {
  const engine = await import("./engine.js");
  const main = await readMain(spec, baseDir);
  const dir = engine.workdir(main);
  if (!(await engine.loadApplied(dir))) return { main };
  return { main, here: { spec: main, dir, run: (args, stdin) => engine.kubectl(dir, args, stdin) } };
}

const answers = async (here: MainHere | undefined): Promise<boolean> => {
  if (!here) return false;
  const engine = await import("./engine.js");
  return engine.kubectl(here.dir, ["get", "--raw", "/readyz", "--request-timeout=10s"]).then(() => true, () => false);
};

/**
 * First step of activating: when the main cluster answers, its apps stop and
 * each database saves a last backup, so the restore loses nothing. When it
 * does not, the restore takes what the bucket has.
 */
export async function stopMainStep(spec: Spec, opts: { baseDir?: string; log?: Log }): Promise<string[]> {
  const log = opts.log ?? (() => {});
  const { main, here } = await mainHere(spec, needFolder(opts.baseDir));
  if (!here) return [`'${main.name}' is not deployed from here, so it was not asked whether it answers: its databases are restored from what its backups had. If it still runs, stop its apps now: they write where this cluster no longer reads.`];
  if (!(await answers(here))) return [`'${main.name}' does not answer: its databases are restored from what its backups had. If it comes back, its apps run against its old databases: stop them, or destroy it.`];
  log(`'${main.name}' answers: stopping its apps and saving a last backup, so that nothing is lost`);
  const { FOLLOW } = await import("./deployer.js");
  await here.run(["delete", "horizontalpodautoscalers", "--all", "-n", FOLLOW.namespace, "--ignore-not-found"]);
  await here.run(["scale", "deployment", "-n", FOLLOW.namespace, "-l", FOLLOW.label, "--replicas=0"]);
  const lines = [`'${main.name}' answered: its apps were stopped. Its databases are still there; do not use them again.`];
  for (const db of databasesOf(spec, main)) lines.push(await lastBackup(db, here.run, main.name, log));
  return lines;
}

/** One database of the main cluster, with nothing left out of the bucket. */
async function lastBackup(db: Database, run: Kubectl, main: string, log: Log): Promise<string> {
  if (db.engine === "mysql") {
    await (await import("./mysql.js")).backupDatabase(db.name, run, { log });
    return `MySQL '${db.name}' of '${main}': last dump saved.`;
  }
  const pg = await import("./postgres.js");
  await pg.backupDatabase(db.name, run, { log });
  // Without it, the end of that backup stays out of the bucket while nothing writes, and the restore never ends.
  const file = await pg.archiveNow(db.name, run, { log });
  return `PostgreSQL '${db.name}' of '${main}': last backup saved, and its changes up to ${file} in the bucket.`;
}

const needFolder = (baseDir: string | undefined): string => {
  if (!baseDir) throw new SpecError("A standby cluster needs the folder of its spec, to read the main one's: give plan the spec file (specFile), not its text.");
  return baseDir;
};

/** Second step: each database of the standby section, restored here from the main cluster's newest backup. Ones already here stay. */
export async function restoreStep(spec: Spec, config: BackupConfig, run: Kubectl, opts: { baseDir?: string; log?: Log }): Promise<string[]> {
  const log = opts.log ?? (() => {});
  const main = await readMain(spec, needFolder(opts.baseDir));
  const dbs = databasesOf(spec, main);
  const lines: string[] = [];
  const pgs = dbs.filter((d) => d.engine === "postgres");
  const mys = dbs.filter((d) => d.engine === "mysql");
  if (pgs.length) {
    const pg = await import("./postgres.js");
    await pg.ensurePostgres(spec, config, run, log);
    for (const db of pgs) lines.push(await restoreOne(db, run, main, () => pg.restoreDatabase(spec, config, { ...db, from: db.name, fromCluster: main.name }, run, { log })));
  }
  if (mys.length) {
    const my = await import("./mysql.js");
    await my.installMysql(spec, config, run);
    for (const db of mys) {
      const backups = main.platform?.mysql.find((m) => m.name === db.name)?.backups;
      lines.push(await restoreOne(db, run, main, () => my.restoreDatabase(spec, config, { name: db.name, size: db.size, backups, from: db.name, fromCluster: main.name }, run, { log })));
    }
  }
  return lines;
}

/** On the secret of a database this cluster restored to its end, from the main cluster named. */
export const RESTORED = "stardust.dev/restored-from";

async function restoreOne(db: Database, run: Kubectl, main: Spec, restore: () => Promise<string>): Promise<string> {
  const kind = db.engine === "postgres" ? "PostgreSQL" : "MySQL";
  const secret = `${db.name}-app`;
  const raw = await run(["get", "secret", secret, ...inDb, "--ignore-not-found", "-o", "json"]);
  if (raw.trim()) {
    // A second activation, after one that stopped half way, goes on with the ones left.
    const notes = (JSON.parse(raw) as { metadata?: { annotations?: Record<string, string> } }).metadata?.annotations ?? {};
    if (notes[RESTORED]) return `${kind} '${db.name}': already restored from '${notes[RESTORED]}'.`;
    throw new SpecError([
      `${kind} '${db.name}' is in this cluster, but its restore did not end: it may be empty or half loaded.`,
      db.engine === "postgres"
        ? `Delete it (kubectl -n databases delete clusters.postgresql.cnpg.io ${db.name}) and activate again: it is restored from the start.`
        : `Delete it (kubectl -n databases delete statefulset,service,cronjob -l stardust.dev/mysql=${db.name}; kubectl -n databases delete secret ${secret}; kubectl -n databases delete pvc data-${db.name}-0) and activate again.`,
    ].join("\n"));
  }
  const said = await restore();
  await run(["annotate", "secret", secret, ...inDb, `${RESTORED}=${main.name}`, "--overwrite"]);
  return `${kind} '${db.name}': restored from the newest backup of '${main.name}'. ${said.split("\n")[0]}`;
}

/**
 * Last step: the visitors of every domain only to this cluster, on the DNS of
 * the witnesses. The main cluster's certificates are copied first when it
 * answers; otherwise cert-manager here asks for new ones once the DNS points
 * here, which takes a few minutes.
 */
export async function sendTrafficStep(spec: Spec, dir: string, opts: { baseDir?: string; request?: typeof fetch }): Promise<string[]> {
  const engine = await import("./engine.js");
  const { siteOf } = await import("./traffic/routes.js");
  const { trafficFor } = await import("./traffic/index.js");
  const { copyCertificates } = await import("./standby.js");
  const baseDir = needFolder(opts.baseDir);
  const domains = (spec.apps ?? []).flatMap(domainsOf);
  if (!domains.length) return ["No app has a domain: there are no visitors to send."];
  const { main, here } = await mainHere(spec, baseDir);
  const run: Kubectl = (args, stdin) => engine.kubectl(dir, args, stdin);
  const certificates = here && (await answers(here)) ? await copyCertificates(spec, here.run, run) : ["The certificates of the domains are asked for again here: HTTPS answers a few minutes after the DNS points here."];
  const to = siteOf(spec, await engine.poolAddresses(dir));
  if (!spec.standby?.traffic) {
    return [...certificates, `Point ${domains.join(", ")} to ${to.address}, where '${spec.name}' answers: the spec has no traffic section, so nothing changed the DNS.`];
  }
  const traffic = await trafficFor(spec.standby.traffic, { baseDir, ...(opts.request ? { request: opts.request } : {}) });
  return [...certificates, ...(await traffic.switch(domains, to, main.name))];
}

/**
 * While a cold standby waits, the witnesses must already answer the domains,
 * with the main cluster's address: the zone is delegated to them once, and an
 * activation only changes the address. This sends them that zone. Refused once
 * this cluster was activated, since it would send the visitors back.
 */
export async function pointDnsAtMain(spec: Spec, baseDir: string, request?: typeof fetch): Promise<string[]> {
  const engine = await import("./engine.js");
  if (!spec.standby?.traffic) throw new SpecError(`The spec of '${spec.name}' has no standby.traffic: the DNS of the domains is wherever it is managed today, and nothing here changes it.`);
  if (await engine.loadApplied(engine.workdir(spec))) throw new SpecError(`Cluster '${spec.name}' was activated, so the visitors go to it: pointing the domains at the cluster of ${spec.standby.of} would send them back. Nothing was changed.`);
  const { main, here } = await mainHere(spec, baseDir);
  if (!here) throw new SpecError(`Cluster '${main.name}' is not deployed from here, so its address is not known. Run this where its plan and apply were run.`);
  const { siteOf } = await import("./traffic/routes.js");
  const { trafficFor } = await import("./traffic/index.js");
  const applied = (await engine.loadApplied(here.dir))!;
  const to = siteOf(applied, await engine.poolAddresses(here.dir));
  const traffic = await trafficFor(spec.standby.traffic, { baseDir, ...(request ? { request } : {}) });
  const domains = (spec.apps ?? []).flatMap(domainsOf);
  return [
    ...(await traffic.switch(domains, to, spec.name)),
    "The zone must be delegated to the witnesses once, in the DNS above it, as docs/witness.md says (DNS on the witnesses); until then this changes nothing visitors see.",
    `Run this again if the load balancer of '${main.name}' changes address: activating only changes what the witnesses answer.`,
  ];
}

/** After activating: what to change so the specs say what runs, and to be protected again. */
export function afterActivating(spec: Spec, main: Spec): string[] {
  const dbs = databasesOf(spec, main);
  const pgs = dbs.filter((d) => d.engine === "postgres").map((d) => `{ name: ${d.name}, size: ${d.size}, instances: ${d.instances} }`);
  const mys = dbs.filter((d) => d.engine === "mysql").map((d) => {
    const backups = main.platform?.mysql.find((m) => m.name === d.name)?.backups;
    return `{ name: ${d.name}, size: ${d.size}${backups === "hourly" ? ", backups: hourly" : ""} }`;
  });
  return [
    `Cluster '${spec.name}' is the main one now. In its spec, take out the standby section${dbs.length ? " and add to platform:" : "."}`,
    ...(pgs.length ? [`  postgres: [${pgs.join(", ")}]`] : []),
    ...(mys.length ? [`  mysql: [${mys.join(", ")}]`] : []),
    `Then plan and rollout work on it as on any cluster. To be protected again, destroy '${main.name}' once it answers (its databases are old), and make a new standby of this one, cold or warm, in another cloud.`,
  ];
}

/** How old the newest file under a folder is, in words, or why it could not be read. */
async function age(config: BackupConfig, prefix: string, now: Date, request?: typeof fetch): Promise<{ at?: Date; text: string }> {
  try {
    const at = await listNewest(config, prefix, request);
    if (!at) return { text: "no backups there" };
    const minutes = Math.round((now.getTime() - at.getTime()) / 60_000);
    return { at, text: minutes < 120 ? `${minutes} min old` : minutes < 2880 ? `${Math.round(minutes / 60)} h old` : `${Math.round(minutes / 1440)} days old` };
  } catch (err) {
    return { text: `could not be read: ${(err as Error).message}` };
  }
}

/**
 * Whether a cold standby could be activated now: for each database, the
 * newest backup of the main cluster and how old it is (what an activation
 * would lose if the main cluster were gone), read from the bucket with this
 * computer's keys, as activating would. Changes nothing.
 */
export async function readiness(spec: Spec, config: BackupConfig, baseDir: string, opts: { now?: Date; request?: typeof fetch } = {}): Promise<{ lines: string[]; ready: boolean }> {
  if (!isCold(spec)) throw new SpecError(`Cluster '${spec.name}' is not a cold standby: its spec has no standby section with cold: true.`);
  const now = opts.now ?? new Date();
  const main = await readMain(spec, baseDir);
  const lines: string[] = [`Cold standby '${spec.name}' of '${main.name}', from bucket ${config.bucket}:`];
  let ready = true;
  for (const db of databasesOf(spec, main)) {
    const found = await newestBackup(db, main, config, now, opts.request);
    lines.push(`  ${found.line}`);
    if (!found.ok) ready = false;
  }
  if (!spec.standby!.databases.length) lines.push("  No databases: activating only creates the cluster and starts the apps.");
  lines.push(ready
    ? "Ready: activate_plan would restore each from that backup. What changed after it is lost if the main cluster is gone; if it answers, a last backup is saved first."
    : "Not ready: activating now would fail or lose more than expected. Fix what is said above.");
  return { lines, ready };
}

/** What standby_ready and standby-ready say: the backups, and with setDns the zone sent to the witnesses. */
export async function readinessReport(spec: Spec, baseDir: string, setDns?: boolean): Promise<{ text: string; ready: boolean }> {
  const { backupConfig } = await import("./backup.js");
  const config = backupConfig();
  if (!config) throw new SpecError("Reading the backups needs the STARDUST_BACKUP_ variables of the main cluster (the same bucket, keys and password): save them with credentials for this spec.");
  const { lines, ready } = await readiness(spec, config, baseDir);
  const dns = setDns ? ["", "DNS:", ...(await pointDnsAtMain(spec, baseDir))] : [];
  return { text: [...lines, ...dns].join("\n"), ready };
}

const newestBackup = (db: Database, main: Spec, config: BackupConfig, now: Date, request?: typeof fetch) =>
  (db.engine === "mysql" ? newestDump : newestChange)(db, main, config, now, request);

/** MySQL: its newest dump, which is late when older than its schedule. */
async function newestDump(db: Database, main: Spec, config: BackupConfig, now: Date, request?: typeof fetch): Promise<{ line: string; ok: boolean }> {
  const { folder } = await import("./mysql.js");
  const found = await age(config, `${folder(main.name)}/${db.name}/`, now, request);
  const hourly = main.platform?.mysql.find((m) => m.name === db.name)?.backups === "hourly";
  const stale = !found.at || now.getTime() - found.at.getTime() > (hourly ? 2 : 26) * 3_600_000;
  const advice = hourly ? "" : " It is dumped once a day: an activation without the main cluster loses up to a day. With backups: hourly on it in the main cluster's spec, up to an hour.";
  return { line: `MySQL '${db.name}': ${found.at ? `newest dump ${found.text}` : `no dumps of it in the folder of '${main.name}'`}.${stale && found.at ? " Older than its schedule: check its backup job in the main cluster." : ""}${advice}`, ok: !!found.at && !stale };
}

/** PostgreSQL: the newest change its archive saved. */
async function newestChange(db: Database, main: Spec, config: BackupConfig, now: Date, request?: typeof fetch): Promise<{ line: string; ok: boolean }> {
  const { listArchives } = await import("./postgres.js");
  const archive = (await listArchives(config, main.name, request ? { request } : {}).catch(() => [] as string[])).filter((a) => a.replace(/-\d{8}t\d{6}z$/, "") === db.name).at(-1);
  if (!archive) return { line: `PostgreSQL '${db.name}': no backups of it in the folder of '${main.name}'.`, ok: false };
  const found = await age(config, `postgres/${main.name}/${archive}/`, now, request);
  // An old time is no fault: a database saves its changes within a minute, and one without writes saves nothing new.
  return { line: `PostgreSQL '${db.name}': newest change saved ${found.text} (${archive}). Each change is saved within a minute, so that is when it was last written to; if it was written since, check its backups in the main cluster.`, ok: !!found.at };
}
