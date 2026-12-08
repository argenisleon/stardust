import { backupConfig, type BackupConfig } from "./backup.js";
import * as engine from "./engine.js";
import type { Kubectl } from "./ingress.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * What the CLI and the MCP server share for a standby taking over (failover)
 * and for watching a cluster from outside (monitor). Each has a description,
 * shown before, and the action.
 */

type Log = (message: string) => void;

const kubectlIn = (dir: string): Kubectl => (args, stdin) => engine.kubectl(dir, args, stdin);

/**
 * The spec failover works on: as written when it has a standby section, and as
 * its role says when it is of a pair (pair.ts). The main cluster of a pair is
 * refused, unless a failover to it stopped after promoting: then it may finish.
 */
async function standingBy(spec: Spec, baseDir: string): Promise<{ spec: Spec; resumed: boolean }> {
  if (!spec.pair) {
    if (!spec.standby) throw new SpecError(`Cluster '${spec.name}' has no pair or standby section: it stands by for no other cluster.`);
    return { spec, resumed: false };
  }
  const { asRole, resolvePair } = await import("./pair.js");
  const { decision, peer } = await resolvePair(spec, baseDir);
  if (decision!.role === "standby") return { spec: asRole(spec, "standby"), resumed: false };
  if (!decision!.tookOver) throw new SpecError(`Cluster '${spec.name}' is already the main one of its pair with '${peer!.name}' (${decision!.why}): there is nothing to fail over. To move to '${peer!.name}', run failover with its spec.`);
  return { spec: asRole(spec, "standby"), resumed: true };
}

export async function describeFailover(given: Spec, baseDir: string): Promise<string[]> {
  const { readMain } = await import("./standby.js");
  const { spec, resumed } = await standingBy(given, baseDir);
  const main = await readMain(spec, baseDir);
  const dbs = spec.standby!.databases.join(", ");
  const again = dbs
    ? `A failover already promoted the databases of '${spec.name}', and '${main.name}' does not follow them yet.`
    : `A failover already made '${spec.name}' the main one, and '${main.name}' was not applied as the standby yet.`;
  return [
    ...(resumed ? [`${again} This would run it again, to finish what was left:`] : []),
    `Would make cluster '${spec.name}' the main one instead of '${main.name}':`,
    `  - if '${main.name}' still answers, stop its apps first, so that nothing writes in two places;`,
    dbs
      ? `  - promote ${dbs}: they accept writes and stop following '${main.name}', which must not be used again;`
      : `  - the database is outside both clusters, so there is nothing to promote${spec.pair ? `: mark '${spec.name}' as the main one of the pair` : ""};`,
    `  - start the apps of '${spec.name}' that were stopped while it stood by${spec.standby!.traffic ? `;\n  - send every visitor of its domains here, and none to '${main.name}' even if it comes back` : ""}.`,
    ...(spec.pair ? [`No spec changes. '${main.name}' becomes the standby when it is applied again${dbs ? `: its databases from before are then deleted, disks included, and copied from '${spec.name}'` : ", and its apps without a port stay stopped"}.`] : []),
    "There is no undo.",
  ];
}

export async function runFailover(given: Spec, baseDir: string, log: Log): Promise<string> {
  const sb = await import("./standby.js");
  const dir = engine.workdir(given);
  const last = await engine.loadApplied(dir);
  if (!last) throw new SpecError(`Cluster '${given.name}' is not deployed from here. Run this where its plan and apply were run.`);
  // As last applied: what runs. Of a pair, read as the standby it is.
  const { spec: applied } = await standingBy(last, baseDir);
  const main = await sb.readMain(applied, baseDir);
  const mainDir = engine.workdir(main);
  const run = kubectlIn(dir);
  const { deployApps, registryAuthFor } = await import("./apps.js");
  const promoted = { ...last, standby: undefined };
  const domains = (applied.apps ?? []).flatMap((a) => (a.domain ? [a.domain] : []));
  const traffic = applied.standby?.traffic;
  return sb.failover(applied, run, { spec: main, run: kubectlIn(mainDir) }, {
    log,
    reachable: () => engine.kubectl(mainDir, ["get", "--raw", "/readyz", "--request-timeout=10s"]).then(() => true, () => false),
    startApps: () => deployApps(promoted, run, { auth: registryAuthFor(promoted), log, baseDir }),
    ...(traffic ? {
      switchTraffic: async () => {
        const { trafficFor } = await import("./traffic/index.js");
        const { siteOf } = await import("./traffic/routes.js");
        const to = siteOf(applied, await engine.poolAddresses(dir));
        return (await trafficFor(traffic, { baseDir })).switch(domains, to, main.name);
      },
    } : {}),
  });
}

function monitorStorage(): BackupConfig {
  const found = backupConfig();
  if (!found) throw new SpecError("The monitor needs the STARDUST_BACKUP_ variables: its key comes from STARDUST_BACKUP_PASSWORD, which every cluster has. Save them with credentials.");
  return found;
}

async function monitorOf(spec: Spec, baseDir: string) {
  const mon = await import("./monitor/index.js");
  const dir = engine.workdir(spec);
  const run = (await engine.loadApplied(dir)) ? kubectlIn(dir) : undefined;
  return { mon, monitor: await mon.monitorFor(spec.monitor, { baseDir }), run };
}

export async function describeMonitor(spec: Spec, baseDir: string, remove: boolean): Promise<string[]> {
  monitorStorage();
  const { monitor, run } = await monitorOf(spec, baseDir);
  if (remove) return [`Would stop watching cluster '${spec.name}'${run ? " and delete its check job" : ""}.`];
  return [...monitor.plan(), `It would install in cluster '${spec.name}' a job that reports to the monitor every minute whether its database replicas are in sync.`];
}

export async function runMonitor(spec: Spec, baseDir: string, remove: boolean, log: Log): Promise<string> {
  const backup = monitorStorage();
  const { mon, monitor, run } = await monitorOf(spec, baseDir);
  if (remove) return mon.removeCheck(spec, await monitor.endpoint(), backup.password, run);
  if (!run) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Run this where its plan and apply were run.`);
  const endpoint = await monitor.deploy(backup.password);
  log(`Monitor at ${endpoint.url}`);
  return mon.installCheck(spec, backup, endpoint, run);
}

/**
 * Recovering the state from the copy on disk, for when the cluster that keeps
 * it cannot be reached. Says how old the copy is and warns when the cluster
 * does answer: then nothing needs recovering, and an old copy would forget
 * what changed since (nodes the autoscaler added, a rollout).
 */
export async function describeStateRestore(spec: Spec): Promise<string[]> {
  const dir = engine.workdir(spec);
  const info = await engine.state.backupInfo(dir);
  if (!info) throw new SpecError(`There is no copy of the state of '${spec.name}' on this computer (${dir}): it is written after each apply and rollout made from here.`);
  const answers = await engine.kubectl(dir, ["get", "--raw", "/readyz", "--request-timeout=10s"]).then(() => true, () => false);
  return [
    `Would replace the state of '${spec.name}' with the copy on disk from ${info.at.toISOString()}, which lists ${info.resources} resource(s). From then on it lives on disk until the next apply or rollout made from here.`,
    answers
      ? "Warning: the cluster answers right now, so its own state can be read and this is not needed. A copy older than the last change would forget it, and the next apply could create or delete things again."
      : "The cluster does not answer, so its state cannot be read; this lets plan, apply and destroy work again.",
  ];
}

export async function runStateRestore(spec: Spec): Promise<string> {
  await engine.restoreState(spec, engine.workdir(spec));
  return "State restored from the copy on disk. It now lives on disk until the next successful apply or rollout.";
}
