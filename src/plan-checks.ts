import type { CheckResult, Fetch } from "./check.js";
import { estimate, formatEstimate } from "./cost.js";
import { checkEverything, type Probe } from "./preflight.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * What `plan` does on its own before planning, so it does not depend on
 * whoever calls it remembering to: it tries what check tries (the credentials,
 * the images of the apps and their secret variables, what the provider wants prepared, the programs),
 * because a token without a permission or an image that is not there otherwise
 * fails half way through apply, with machines already created; and it says what the cluster costs, so the cost is in what
 * is approved.
 */

/** A check that could not be made (the provider did not answer) says nothing about what it looked for. */
const unknown = (r: CheckResult) => r.status === "failed" && r.detail.startsWith("Could not check it");

/** What would make apply fail: a credential not set, refused or without a permission, an image, a program or the variables of an app that are not there. */
export const blocking = (results: CheckResult[]): CheckResult[] => results.filter((r) => r.status === "missing" || (r.status === "failed" && !unknown(r)));

const line = (r: CheckResult) => `${r.name}: ${r.status}. ${r.detail}`;

/** Why plan stops, or what it says of the credentials when it goes on. */
export function credentialsVerdict(results: CheckResult[]): { refusal?: string; lines: string[] } {
  const bad = blocking(results);
  if (bad.length) {
    return {
      lines: [],
      refusal: [
        `Not planned: ${bad.length} of what check tries would make apply fail, some after it created machines:`,
        ...bad.map(line),
        "Fix them (credentials for a token; then check) and plan again. To plan anyway, --skip-check (skipCheck: true in the MCP tool).",
      ].join("\n"),
    };
  }
  const notes = results.filter((r) => r.status !== "ok");
  return { lines: [`Checked: ${results.length} tried, none would make apply fail.`, ...notes.map((r) => (unknown(r) ? `${r.name}: not tried. ${r.detail}` : line(r)))] };
}

/** Tries everything check tries for the spec, and throws when something would make apply fail. */
export async function checkBeforePlan(spec: Spec, skip: boolean | undefined, env: Record<string, string | undefined> = process.env, request: Fetch = fetch, probe?: Probe, baseDir?: string): Promise<string[]> {
  if (skip) return ["Checked: nothing tried (skip-check). A token without a permission, an image that is not there, or variables of the apps that cannot be read, fail during apply."];
  const verdict = credentialsVerdict(await checkEverything(spec, env, request, probe, baseDir));
  if (verdict.refusal) throw new SpecError(verdict.refusal);
  return verdict.lines;
}

/** What the cluster of the spec costs each month, for the plan. */
export const costLines = (spec: Spec): string[] => ["Monthly cost of this cluster once applied:", formatEstimate(estimate(spec))];

/**
 * A plan, as the command line and the MCP tool both make it. What would stop apply (a credential, what the platform
 * needs, a cache without its image) stops here, before anything is planned.
 */
export async function planCluster(spec: Spec, baseDir: string, skipCheck?: boolean, activate?: boolean) {
  const engine = await import("./engine.js");
  const pair = await import("./pair.js");
  const cold = await import("./cold.js");
  // A cold standby is created only on purpose: activating it stops the main cluster and moves the visitors.
  const dir = engine.workdir(spec);
  // Activated before: the spec still says cold, but the cluster is the main one now.
  if (!activate && cold.isCold(spec) && (await engine.loadApplied(dir))) throw new SpecError(`Cluster '${spec.name}' was activated: it is the main one now. Change its spec as activate said (take out standby, put its databases in platform), then plan or rollout_plan.`);
  if (cold.isCold(spec) !== !!activate) throw new SpecError(activate ? `Cluster '${spec.name}' is not a cold standby (standby with cold: true): plan it with plan.` : cold.coldRefusal(spec));
  const checks = await checkBeforePlan(spec, skipCheck, process.env, fetch, undefined, baseDir);
  // Of a pair: whether apply would make it the main cluster or the standby, as both clusters are now.
  const role = await pair.planRole(spec, baseDir);
  (await import("./platform.js")).platformNeeds(role.spec);
  const { describeClusterSteps } = await import("./cluster-steps.js");
  const steps = [...role.lines, ...describeClusterSteps(role.spec, await engine.loadApplied(dir))];
  // The cache it names must keep its image where its machines are.
  const cache = await (await import("./cache/index.js")).useCache(spec, baseDir, dir);
  if (cache) steps.unshift(cache);
  // Of a pair: with the port of its databases open to the nodes of the other cluster (pair.ts).
  const summary = await engine.plan(await pair.openToPeer(spec, baseDir), dir);
  const ready = activate ? await activationReadiness(spec, baseDir) : [];
  return { summary, steps: [...steps, ...ready], checks: [...checks, ...costLines(spec)] };
}

/** For the plan of an activation: how old the backups it restores are, so what it would lose is in what is approved. */
async function activationReadiness(spec: Spec, baseDir: string): Promise<string[]> {
  const { backupConfig } = await import("./backup.js");
  const config = backupConfig();
  if (!config) throw new SpecError("Activating restores the main cluster's backups: it needs its STARDUST_BACKUP_ variables (the same bucket, keys and password). Save them with credentials.");
  const { readiness } = await import("./cold.js");
  const { lines, ready } = await readiness(spec, config, baseDir);
  if (!ready) throw new SpecError(["Not planned: the backups to restore are not there or not as expected.", ...lines].join("\n"));
  return lines;
}
