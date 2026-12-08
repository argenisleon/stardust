import { appSteps, appsToApply, type DeployOptions } from "./apps.js";
import * as engine from "./engine.js";
import { checkEmail, type Kubectl } from "./ingress.js";
import { platformSteps } from "./platform.js";
import type { Spec } from "./spec.js";
import { numbered, planSteps, runPlan, stepTimes, type Step, type StepResult } from "./steps.js";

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
 * The steps run one at a time, in the order they are listed: the order apply
 * always had. Their `needs` are written for when some run together.
 */

/** What a step belongs to: how its lines are shown, and what to say when it fails. */
type Group = "access" | "platform" | "standby" | "apps" | "traffic";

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
  if (spec.platform) add("platform", of("access"), platformSteps(spec, run, { dir, log: opts.log, baseDir: opts.baseDir }));
  if (spec.standby) {
    // After the platform: it installs PostgreSQL too, on the same disks.
    add("standby", of("platform"), [{
      id: "standby", title: standbyTitle(spec.standby), needs: [],
      run: async () => {
        log("Following the databases of the main cluster");
        return (await import("./standby.js")).standbyStep(spec, dir, run, opts);
      },
    }]);
  }
  if (appsToApply(spec, previous)) {
    // The apps read how to reach their databases, and the copies of the main cluster's.
    // What publishes them installs cert-manager again: never at once with the step that does.
    add("apps", [...databasesOfApps(spec, steps), ...of("standby"), ...of("platform").filter((id) => id === "cert-manager")], appSteps(spec, run, opts));
  }
  if (spec.standby?.traffic) {
    // Once the apps answer here, the traffic may be sent to them.
    add("traffic", of("standby", "apps"), [{
      id: "traffic", title: trafficTitle(spec.standby), needs: [],
      run: async () => {
        log("Putting the traffic in front of both clusters");
        return (await import("./standby.js")).trafficStep(spec, dir, { baseDir: opts.baseDir });
      },
    }]);
  }
  return steps;
}

/** For `plan`: what apply does after the machines, as the numbered steps it runs. Empty when it does nothing. */
export function describeClusterSteps(spec: Spec, previous: Spec | undefined): string[] {
  const { steps } = planSteps(clusterSteps(spec, previous, { dir: "", run: async () => "", opts: {} }));
  if (!steps.length) return [];
  return [
    "After the machines, apply does these steps inside the cluster, one after another, and says how long each took:",
    ...numbered(steps),
    ...(spec.standby ? ["If the main cluster took over from this one in a failover, apply first deletes this one's databases from before it, disks included, and copies them again from there: anything this cluster wrote after the failover is lost."] : []),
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

/** The warning of the step that failed, and what was not done because of it. */
function failure(results: StepResult<ClusterStep>[]): string[] {
  const failed = results.find((r) => r.status === "failed");
  if (!failed) return [];
  const { warning, whole } = GROUPS[failed.step.group];
  const message = failed.error?.message ?? "";
  const skipped = results.filter((r) => r.status === "skipped").map((r) => r.step.title);
  return [
    warning(whole ? message : message.split("\n")[0]!),
    `The step that failed: ${failed.step.title}.${skipped.length ? ` Not done because of it: ${skipped.join("; ")}.` : ""}`,
  ];
}

/** What apply says of its steps: their lines, the failure if there was one, and how long each took. */
export function report(results: StepResult<ClusterStep>[]): string[] {
  if (!results.length) return [];
  return [...said(results), ...failure(results), "Time of each step:", ...stepTimes(results)];
}

/**
 * `apply`: the machines of a reviewed plan, then the steps of the spec in that
 * plan. When a step fails, the machines stay changed and it says so; nothing
 * after it starts.
 */
export async function applyWithApps(dir: string, planId: string, opts: DeployOptions = {}): Promise<{ text: string; appsFailed: boolean }> {
  checkEmail(opts.email);
  const previous = await engine.loadApplied(dir);
  const machines = await engine.apply(dir, planId);
  const applied = await engine.loadApplied(dir);
  if (!applied) return { text: machines, appsFailed: false };
  const run: Kubectl = (args, stdin) => engine.kubectl(dir, args, stdin);
  const results = await runPlan(planSteps(clusterSteps(applied, previous, { dir, run, opts })), { stopOnFailure: true });
  return { text: [machines, ...report(results)].join("\n"), appsFailed: results.some((r) => r.status === "failed") };
}
