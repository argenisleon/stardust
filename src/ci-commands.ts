import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { accessSecret, planIdIfReviewed, requireAccessOnRunner, restoreAccess, reviewedPlan, shareAccess } from "./ci.js";
import { closeDoors, openDoor } from "./ci-door.js";
import { deployWorkflow } from "./ci-workflow.js";
import * as engine from "./engine.js";
import { SpecError, type Spec } from "./spec.js";

/** The commands of deploying from a workflow (docs/ci.md), apart from the main switch of the CLI. */

type Values = Record<string, string | boolean | string[] | undefined>;
const str = (v: Values[string]) => (typeof v === "string" ? v : undefined);

export const CI_COMMANDS = new Set(["ci-door", "deploy-workflow"]);

/** The commit of the stardust that is running, for the workflow to run the same one. */
function stardustCommit(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: path.dirname(import.meta.dirname), encoding: "utf8" }).trim();
  } catch {
    throw new SpecError("Could not tell which commit of stardust this is (it is not a git checkout). Pass --stardust-ref <commit>.");
  }
}

/** The spec's path from the root of its git repository. */
function pathInRepository(file: string): string {
  const full = path.resolve(file);
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: path.dirname(full), encoding: "utf8" }).trim();
    return path.relative(root, full).split(path.sep).join("/");
  } catch {
    throw new SpecError(`${file} is not in a git repository; the workflow lives in the repository of the spec.`);
  }
}

/** Writes the workflow and saves the access to the cluster in Infisical, which the workflow needs. */
export async function deployWorkflowCommand(file: string, spec: Spec, values: Values): Promise<{ workflow: string; shared: string; target: string }> {
  const specPath = str(values["spec-path"]) ?? pathInRepository(file);
  const workflow = deployWorkflow(spec, {
    specPath,
    stardustRef: str(values["stardust-ref"]) ?? stardustCommit(),
    branch: str(values.branch),
    environment: str(values.environment),
    // A spec that names its Infisical environment needs none in the workflow.
    infisicalEnvironment: spec.credentials?.infisical ? undefined : (process.env.STARDUST_INFISICAL_ENV ?? "prod"),
  });
  // The folder of the cluster and the Infisical link are found from the working directory, as plan and apply do.
  const shared = await shareAccess(spec, engine.workdir(spec));
  return { workflow, shared, target: `.github/workflows/stardust-${spec.name}.yml` };
}

export async function runCiCommand(command: string, file: string, spec: Spec, values: Values): Promise<void> {
  if (command === "ci-door") {
    if (values.close) return void console.log(await closeDoors(spec));
    const ip = str(values.ip);
    if (!ip) throw new SpecError("ci-door needs --ip <address of this runner>, or --close.");
    return void console.log(await openDoor(spec, ip, process.env.GITHUB_RUN_ID ?? String(Date.now())));
  }
  const { workflow, shared, target } = await deployWorkflowCommand(file, spec, values);
  console.error(`${shared}\nSave the workflow below as ${target} and push it. See docs/ci.md for the two secrets it needs.`);
  console.log(workflow);
}

/**
 * Before plan and apply: the access to the cluster from Infisical when this folder has none, and on a
 * runner a refusal instead of a plan that would create the cluster again. Returns the plan id to apply
 * when apply was given --reviewed.
 */
export async function beforeDeploy(command: string, spec: Spec, values: Values): Promise<string | undefined> {
  if (command !== "plan" && command !== "apply") return undefined;
  const dir = engine.workdir(spec);
  const restored = await restoreAccess(spec, dir);
  if (restored) console.error(restored);
  if (command === "plan") return void (await requireAccessOnRunner(spec, dir));
  const reviewed = str(values.reviewed);
  return reviewed ? planIdIfReviewed(dir, reviewed) : undefined;
}

/** After plan: what was reviewed, for the apply of the workflow to compare with. */
export async function afterPlan(spec: Spec, values: Values): Promise<void> {
  const file = str(values["save-review"]);
  if (file) await writeFile(file, JSON.stringify(await reviewedPlan(engine.workdir(spec)), null, 2) + "\n");
}

/** After apply: keeps the access in Infisical current, when it is kept there. */
export async function afterApply(spec: Spec): Promise<void> {
  if (!process.env[accessSecret(spec.name)]) return;
  try {
    await shareAccess(spec, engine.workdir(spec));
  } catch (err) {
    console.error(`Warning: could not update ${accessSecret(spec.name)} in Infisical (${(err as Error).message}). The workflow keeps using the one there.`);
  }
}
