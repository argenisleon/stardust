import { readFile } from "node:fs/promises";
import path from "node:path";
import { replaceRefusal } from "./apply-guards.js";
import { appSteps, appsToApply, type DeployOptions } from "./apps.js";
import * as engine from "./engine.js";
import { checkEmail, type Kubectl } from "./ingress.js";
import { platformSteps } from "./platform.js";
import { parseSpec, SpecError, type Spec } from "./spec.js";
import { AT_ONCE, formatDuration, numbered, planSteps, runPlan, stepTimes, type Step, type StepResult } from "./steps.js";

/**
 * What `apply` does inside the cluster once its machines are there, as steps
 * that say what each needs (steps.ts): from a spec, and the one applied before,
 * to the steps. Building them reads and changes nothing, so `plan` shows the
 * same steps `apply` runs; what already exists is read when a step runs.
 *
 * This is the layer another engine could take over one day: it only makes the
 * cluster be what the spec says. What is done on request stays out of it:
 * rollout, backups, restore, failover, the autoscaler, the witness, destroy.
 *
 * Steps that do not need each other run at once, up to AT_ONCE; each
 * starts in the order listed once what it needs has ended well.
 */



/** What a step belongs to: how its lines are shown, and what to say when it fails. */
type Group = "access" | "pair" | "platform" | "standby" | "activate" | "apps" | "traffic";

export interface ClusterStep extends Step {
  group: Group;
}

export interface ClusterContext {
  /** The working folder of the cluster. */
  dir: string;
  run: Kubectl;
  opts: DeployOptions;
}

const GROUPS: Record<Group, { title?: string; warning: (reason: string) => string; whole?: boolean }> = {
  access: { warning: (r) => `Warning: ${r}` },
  pair: {
    title: "Pair:",
    warning: (r) => `Warning: the cluster was changed, but its role in the pair was not written: ${r}\nFix that and run apply again.`,
  },
  platform: {
    title: "Platform:",
    warning: (r) => `Warning: the cluster was changed, but its platform was not installed, nor its apps: ${r}\nFix that and run the platform command with --yes, then apps --yes.`,
  },
  standby: {
    title: "Standby:",
    warning: (r) => `Warning: the cluster was changed, but it does not follow the main cluster's databases, and its apps were not deployed: ${r}\nFix that and run apply again.`,
    // The whole error, not only its first line: it may say what to change.
    whole: true,
  },
  activate: {
    title: "Activation:",
    warning: (r) => `Warning: the cluster was created, but its activation did not end: ${r}\nFix that and activate again (activate_plan, then activate): it goes on with what is left.`,
    whole: true,
  },
  apps: { warning: (r) => `Warning: the cluster was changed, but its apps were not deployed: ${r}\nFix that and run the apps command with --yes.` },
  traffic: {
    title: "Visitors:",
    warning: (r) => `Warning: the cluster and its apps are ready, but visitors are not sent to it: ${r}\nFix that and run apply again.`,
  },
};

const standbyTitle = (s: NonNullable<Spec["standby"]>) => `Follow, in sync, ${s.databases.join(", ")} of the cluster of ${s.of}`;
const trafficTitle = (s: NonNullable<Spec["standby"]>) => `Put ${s.traffic === "cloudflare" ? "Cloudflare" : "the DNS of the witnesses"} in front of both clusters`;

/** The steps of the databases the apps read how to reach, among those given. */
function databasesOfApps(spec: Spec, steps: Step[]): string[] {
  const ids = new Set(steps.map((s) => s.id));
  const wanted = (spec.apps ?? []).flatMap((a) => [...(a.database ? [`mysql:${a.database}`, `postgres:${a.database}`] : []), ...(a.redis ? [`redis:${a.redis}`] : [])]);
  return wanted.filter((id) => ids.has(id));
}

/** The steps of `apply` after the machines, in the order they run. */
export function clusterSteps(spec: Spec, previous: Spec | undefined, { dir, run, opts }: ClusterContext): ClusterStep[] {
  const log = opts.log ?? (() => {});
  const steps: ClusterStep[] = [];
  const of = (...groups: Group[]) => steps.filter((s) => groups.includes(s.group)).map((s) => s.id);
  const add = (group: Group, needs: string[], list: Step[]) => steps.push(...list.map((s) => ({ ...s, group, needs: [...new Set([...s.needs, ...needs])] })));

  if (spec.provider === "vultr" && !!process.env.STARDUST_VULTR_SETUP_KEY?.trim()) {
    add("access", [], [{
      id: "vultr-access", title: "Allow the nodes in Vultr's Access Control", needs: [],
      run: async () => {
        log("Allowing the nodes in Vultr's Access Control");
        return (await import("./vultr-setup.js")).allowNodes(spec, (args) => run(args));
      },
    }]);
  }
  // After the access: the driver of the disks calls Vultr from the nodes, which must be allowed first.
  if (spec.pair && !spec.pair.databases.length) {
    // A pair without databases keeps the role on a mark, which the databases would otherwise say (pair.ts).
    const role = spec.standby ? "standby" : "main";
    add("pair", [], [{
      id: "pair-role", title: `Mark this cluster as the ${role === "main" ? "main one" : "one that stands by"} of its pair`, needs: [],
      run: async () => {
        await (await import("./pair.js")).markRole(run, role);
        return [`Marked as the ${role === "main" ? "main cluster" : "standby"} of the pair with the cluster of ${spec.pair!.with}.`];
      },
    }]);
  }
  if (spec.platform) add("platform", of("access"), platformSteps(spec, run, { dir, log: opts.log, baseDir: opts.baseDir, email: opts.email }));
  // After the platform: it installs PostgreSQL too, on the same disks.
  if (spec.standby) add(spec.standby.cold ? "activate" : "standby", of("platform"), standbySteps(spec, { dir, run, opts }));
  if (appsToApply(spec, previous)) {
    // What publishes them installs cert-manager again: never at once with the step that does.
    const certManager = of("platform").filter((id) => id === "cert-manager");
    // The check and the apps read how to reach their databases, and the copies of the main cluster's.
    // Traefik reads none: it is installed meanwhile, and the check that guards the apps still runs before them.
    const databases = databasesOfApps(spec, steps).concat(of("standby", "activate"));
    const needs = (s: Step) => (s.id === "ingress" ? [] : s.id === "apps-check" ? databases : s.needs.concat(databases));
    add("apps", certManager, appSteps(spec, run, opts).map((s) => ({ ...s, needs: needs(s) })));
  }
  // Of a standby, once the apps answer here, the traffic may be sent to them.
  add("traffic", spec.standby ? of("standby", "activate", "apps") : [], trafficSteps(spec, { dir, run, opts }));
  return steps;
}

/** What a standby does after its platform: follow the main cluster's databases, or, cold, be activated. */
function standbySteps(spec: Spec, ctx: ClusterContext): Step[] {
  if (spec.standby!.cold) return activateSteps(spec, ctx);
  if (!spec.standby!.databases.length) return [];
  const { dir, run, opts } = ctx;
  return [{
    id: "standby", title: standbyTitle(spec.standby!), needs: [],
    run: async () => {
      opts.log?.("Following the databases of the main cluster");
      return (await import("./standby.js")).standbyStep(spec, dir, run, opts);
    },
  }];
}

/** Who sends the visitors: to this activated cold standby only, to both clusters, or Cloudflare following the main one of a pair. */
function trafficSteps(spec: Spec, { dir, opts }: ClusterContext): Step[] {
  const baseDir = { baseDir: opts.baseDir };
  if (spec.standby?.cold) {
    return [{
      id: "traffic", title: spec.standby.traffic ? "Send every visitor of the domains here, on the DNS of the witnesses, and none to the main cluster" : "Say where to point the domains", needs: [],
      run: async () => {
        opts.log?.("Sending the visitors here");
        return (await import("./cold.js")).sendTrafficStep(spec, dir, baseDir);
      },
    }];
  }
  if (spec.standby?.traffic) {
    return [{
      id: "traffic", title: trafficTitle(spec.standby), needs: [],
      run: async () => {
        opts.log?.("Putting the traffic in front of both clusters");
        return (await import("./standby.js")).trafficStep(spec, dir, baseDir);
      },
    }];
  }
  if (spec.pair?.traffic !== "cloudflare" || spec.standby) return [];
  return [{
    id: "traffic", title: "Keep this cluster's address in Cloudflare's load balancer", needs: [],
    run: async () => (await import("./standby.js")).followTrafficStep(spec, dir, baseDir),
  }];
}

/** Activating a cold standby (cold.ts): the main cluster stopped if it answers, then its databases restored here. */
function activateSteps(spec: Spec, { run, opts }: ClusterContext): Step[] {
  const log = opts.log ?? (() => {});
  const of = spec.standby!.of;
  const stop: Step = {
    id: "stop-main", title: `If the cluster of ${of} answers, stop its apps and save a last backup of each database`, needs: [],
    run: async () => (await import("./cold.js")).stopMainStep(spec, { baseDir: opts.baseDir, log }),
  };
  if (!spec.standby!.databases.length) return [stop];
  return [stop, {
    id: "restore", title: `Restore ${spec.standby!.databases.join(", ")} from the newest backups of the cluster of ${of}`, needs: ["stop-main"],
    run: async () => {
      const { backupConfig } = await import("./backup.js");
      const config = backupConfig();
      if (!config) throw new SpecError("Restoring the databases needs the STARDUST_BACKUP_ variables of the main cluster: the same bucket, keys and password. Save them with credentials.");
      log("Restoring the databases of the main cluster");
      return (await import("./cold.js")).restoreStep(spec, config, run, { baseDir: opts.baseDir, log });
    },
  }];
}

const coldNote = (dbs: string[]) => dbs.length
  ? "This activates a cold standby. If the main cluster does not answer, what changed after its newest backups is lost (up to a minute for PostgreSQL, up to the last dump for MySQL); if it answers, a last backup is saved first and nothing is lost. There is no undo: the main cluster's databases must not be used again."
  : "This activates a cold standby. Its apps start against the same database as the main cluster's, so those of the main cluster are stopped first if it answers. There is no undo.";

/** For `plan`: what apply does after the machines, as the numbered steps it runs. Empty when it does nothing. */
export function describeClusterSteps(spec: Spec, previous: Spec | undefined): string[] {
  const { steps } = planSteps(clusterSteps(spec, previous, { dir: "", run: async () => "", opts: {} }));
  if (!steps.length) return [];
  const number = new Map(steps.map((s, i) => [s.id, i + 1]));
  const after = (s: Step) => (s.needs.length ? ` (after ${s.needs.map((n) => number.get(n)).join(", ")})` : "");
  return [
    "After the machines, apply does these steps inside the cluster, several at once when they do not need each other, and says how long each took:",
    ...numbered(steps).map((line, i) => line + after(steps[i]!)),
    // Of a pair, the line of its role says so only when it applies (pair.ts).
    ...(spec.standby?.cold ? [coldNote(spec.standby.databases)] : []),
    ...(spec.standby?.databases.length && !spec.pair && !spec.standby.cold ? ["If the main cluster took over from this one in a failover, apply first deletes this one's databases from before it, disks included, and copies them again from there: anything this cluster wrote after the failover is lost. apply refuses to, unless it is given --replace-databases (replaceDatabases: true in the MCP tool)."] : []),
  ];
}

/** What the steps that ended said, by group, in the order they ran. */
function said(results: StepResult<ClusterStep>[]): string[] {
  return (Object.keys(GROUPS) as Group[]).flatMap((group) => {
    const done = results.filter((r) => r.step.group === group && r.status === "done");
    if (!done.length) return [];
    const lines = done.flatMap((r) => r.lines);
    const { title } = GROUPS[group];
    return title ? [title, ...lines.map((l) => `  ${l}`)] : lines;
  });
}

/** The warning of each step that failed (the others went on), and what was not done because of them. */
function failure(results: StepResult<ClusterStep>[]): string[] {
  const failed = results.filter((r) => r.status === "failed");
  if (!failed.length) return [];
  const skipped = results.filter((r) => r.status === "skipped").map((r) => r.step.title);
  const warnings = failed.map((f) => {
    const { warning, whole } = GROUPS[f.step.group];
    const message = f.error?.message ?? "";
    return warning(whole ? message : message.split("\n")[0]!);
  });
  const which = `${failed.length > 1 ? "The steps that failed" : "The step that failed"}: ${failed.map((f) => f.step.title).join("; ")}.`;
  return [...warnings, `${which}${skipped.length ? ` Not done because of it: ${skipped.join("; ")}.` : ""}`];
}

/** What apply says of its steps: their lines, the failure if there was one, and how long each took. */
export function report(results: StepResult<ClusterStep>[], totalMs?: number): string[] {
  if (!results.length) return [];
  const total = totalMs === undefined ? [] : [`Inside the cluster, in all: ${formatDuration(totalMs)}.`];
  return [...said(results), ...failure(results), "Time of each step:", ...stepTimes(results), ...total];
}

/** What apply takes beyond the plan id: what deploying needs, and what it refuses unless told (apply-guards.ts). */
/** `specFile`: the spec's file, for the inventory of what this computer deployed (inventory/). */
type ApplyOptions = DeployOptions & { allowOffline?: boolean; specFile?: string };

/**
 * Before any machine changes: a cluster that would stand by for the one that
 * took over from it, and so delete its own databases from before the failover,
 * is refused. What cannot be read now (a cluster that does not answer) is read
 * again by the step that deletes, which refuses the same.
 */
async function refuseReplacing(dir: string, baseDir: string | undefined): Promise<void> {
  if (!baseDir) return;
  let found: { cluster: string; main: string; names: string[] };
  try {
    const planned = parseSpec(await readFile(path.join(dir, "planned.yaml"), "utf8"));
    const role = (await inRole(planned, baseDir)).spec;
    if (!role?.standby?.databases.length || role.standby.cold) return;
    const { retiredDatabases } = await import("./standby.js");
    found = { cluster: planned.name, ...(await retiredDatabases(role, (args, stdin) => engine.kubectl(dir, args, stdin), baseDir)) };
  } catch {
    return;
  }
  if (found.names.length) throw new SpecError(replaceRefusal(found.cluster, found.main, found.names, false));
}

/**
 * `apply`: the machines of a reviewed plan, then the steps of the spec in that
 * plan. When a step fails, the machines stay changed and it says so; nothing
 * after it starts.
 */
export async function applyWithApps(dir: string, planId: string, opts: ApplyOptions = {}): Promise<{ text: string; appsFailed: boolean }> {
  checkEmail(opts.email);
  const previous = await engine.loadApplied(dir);
  if (previous && !opts.replaceDatabases) await refuseReplacing(dir, opts.baseDir);
  const machines = await engine.apply(dir, planId, { offline: opts.allowOffline });
  const last = await engine.loadApplied(dir);
  if (!last) return { text: machines, appsFailed: false };
  // Its machines exist from now on, whatever the steps inside do.
  const inventory = await import("./inventory/registry.js");
  await inventory.recordQuietly(() => inventory.clusterEntry(last, dir, opts.specFile, opts.baseDir));
  const role = await inRole(last, opts.baseDir);
  if (!role.spec) return { text: [machines, ...role.lines].join("\n"), appsFailed: true };
  const run: Kubectl = (args, stdin) => engine.kubectl(dir, args, stdin);
  const began = performance.now();
  // A step that fails stops what needs it; the others go on, so a second apply has less to do.
  const results = await runPlan(planSteps(clusterSteps(role.spec, previous, { dir, run, opts })), { concurrency: AT_ONCE });
  // Once: a cluster with nothing inside to do would otherwise wait here for what it saved.
  const balancer = await engine.restoreApiBalancer(dir, 0);
  const failed = results.some((r) => r.status === "failed");
  const after = role.spec.standby?.cold && !failed && opts.baseDir ? await activated(role.spec, opts.baseDir) : [];
  return { text: [machines, ...role.lines, ...report(results, performance.now() - began), ...(balancer ? [balancer] : []), ...after].join("\n"), appsFailed: failed };
}

/** Once a cold standby is activated: what to change in the specs. */
async function activated(spec: Spec, baseDir: string): Promise<string[]> {
  const { readMain } = await import("./standby.js");
  const { afterActivating } = await import("./cold.js");
  return ["", ...afterActivating(spec, await readMain(spec, baseDir))];
}

/**
 * Of a pair: whether the cluster is the main one or stands by is read now, from
 * both clusters, and its spec is read that way (pair.ts). When it cannot be
 * read there is no spec: nothing inside the cluster is touched, and it says why.
 */
async function inRole(applied: Spec, baseDir: string | undefined): Promise<{ spec?: Spec; lines: string[] }> {
  if (!applied.pair) return { spec: applied, lines: [] };
  const pair = await import("./pair.js");
  try {
    const resolved = await pair.resolvePair(applied, baseDir);
    return { spec: resolved.spec, lines: pair.describeRole(resolved) };
  } catch (err) {
    return { lines: [`Warning: the cluster was changed, but its platform and its apps were left as they were, because its role in the pair could not be read: ${(err as Error).message}\nFix that and run apply again.`] };
  }
}
