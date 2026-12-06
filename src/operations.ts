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

export async function describeFailover(spec: Spec, baseDir: string): Promise<string[]> {
  const { readMain } = await import("./standby.js");
  if (!spec.standby) throw new SpecError(`Cluster '${spec.name}' has no standby section: it stands by for no other cluster.`);
  const main = await readMain(spec, baseDir);
  return [
    `Would make cluster '${spec.name}' the main one instead of '${main.name}':`,
    `  - if '${main.name}' still answers, stop its apps first, so that nothing writes in two places;`,
    `  - promote ${spec.standby.databases.join(", ")}: they accept writes and stop following '${main.name}', which must not be used again;`,
    `  - start the apps of '${spec.name}' that were stopped while it stood by${spec.standby.traffic ? `;\n  - send every visitor of its domains here, and none to '${main.name}' even if it comes back` : ""}.`,
    "There is no undo.",
  ];
}

export async function runFailover(spec: Spec, baseDir: string, log: Log): Promise<string> {
  const sb = await import("./standby.js");
  const main = await sb.readMain(spec, baseDir);
  const dir = engine.workdir(spec);
  const applied = await engine.loadApplied(dir);
  if (!applied) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Run this where its plan and apply were run.`);
  const mainDir = engine.workdir(main);
  const run = kubectlIn(dir);
  const { deployApps, registryAuthFor } = await import("./apps.js");
  const promoted = { ...applied, standby: undefined };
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
