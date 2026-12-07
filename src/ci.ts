import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setLinkedSecret } from "./infisical.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * Deploying from GitHub Actions (docs/ci.md).
 *
 * A cluster is created from a computer; after that, a workflow plans each change of the spec in its
 * pull request and someone with write access applies it. The runner has no folder of its own, so the
 * access to the cluster (its kubeconfig and where its state lives) is kept in the Infisical project the
 * spec's folder is linked to, next to the tokens, and taken from there. The API of the cluster only
 * answers the addresses of adminCidrs, so each run opens a firewall of its own to the runner's address
 * and deletes it at the end.
 */

type Env = Record<string, string | undefined>;

/** The secret that holds the access to a cluster: STARDUST_ACCESS_<NAME>. */
export const accessSecret = (cluster: string): string => `STARDUST_ACCESS_${cluster.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

/** What a folder needs to reach a cluster and its state; the state itself stays in the cluster. */
const ACCESS_FILES = ["kubeconfig", "backend.json", "applied.yaml", "storage.json"];

async function readIfThere(file: string): Promise<string | undefined> {
  return readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
}

/** The files of the folder of a cluster, packed in one value. */
export async function packAccess(dir: string): Promise<string> {
  const files: Record<string, string> = {};
  for (const name of ACCESS_FILES) {
    const text = await readIfThere(path.join(dir, name));
    if (text !== undefined) files[name] = text;
  }
  if (!files["backend.json"] || !files.kubeconfig) throw new SpecError(`The state of this cluster is not kept in the cluster yet, so it cannot be shared. Run apply once from this computer first.`);
  return Buffer.from(JSON.stringify(files)).toString("base64");
}

/**
 * Writes the folder of a cluster from its access in Infisical, when this machine has none of its own
 * (a runner, or another person's computer). Returns what it did, or undefined when there was nothing to do.
 */
export async function restoreAccess(spec: Spec, dir: string, env: Env = process.env): Promise<string | undefined> {
  const packed = env[accessSecret(spec.name)];
  if (!packed || (await readIfThere(path.join(dir, "backend.json"))) !== undefined) return undefined;
  // SAFETY: written by packAccess.
  const files = JSON.parse(Buffer.from(packed, "base64").toString("utf8")) as Record<string, string>;
  await mkdir(dir, { recursive: true });
  for (const name of ACCESS_FILES.filter((n) => files[n] !== undefined)) await writeFile(path.join(dir, name), files[name]!, { mode: 0o600 });
  return `Took the access to cluster '${spec.name}' from Infisical (${accessSecret(spec.name)}).`;
}

/** Saves the access to a cluster in its Infisical project, so a workflow (or a teammate) can reach it. */
export async function shareAccess(spec: Spec, dir: string, env: Env = process.env, cwd = process.cwd()): Promise<string> {
  const packed = await packAccess(dir);
  const environment = await setLinkedSecret(accessSecret(spec.name), packed, env, cwd, undefined, spec.credentials?.infisical);
  env[accessSecret(spec.name)] = packed;
  return `Saved the access to cluster '${spec.name}' in Infisical as ${accessSecret(spec.name)} (environment '${environment}'). It reaches the cluster as its administrator: give that project only to who deploys.`;
}

/** On a runner, a cluster this machine cannot reach would look like a new one: refuse instead of planning to create it twice. */
export async function requireAccessOnRunner(spec: Spec, dir: string, env: Env = process.env): Promise<void> {
  if (env.GITHUB_ACTIONS !== "true") return;
  if ((await readIfThere(path.join(dir, "backend.json"))) !== undefined) return;
  throw new SpecError(`No access to cluster '${spec.name}' here: Infisical has no ${accessSecret(spec.name)}. Create the cluster from a computer, then run deploy-workflow there (or the deploy_workflow tool), which saves its access in Infisical.`);
}

/** What was reviewed of a plan: its changes and the spec it was made from, without its id. */
export interface Reviewed {
  create: string[];
  update: string[];
  replace: string[];
  delete: string[];
  spec: string;
}

export async function reviewedPlan(dir: string): Promise<Reviewed> {
  const summary = await readIfThere(path.join(dir, "plan-summary.json"));
  const planned = await readIfThere(path.join(dir, "planned.yaml"));
  if (!summary || planned === undefined) throw new SpecError("No saved plan found. Run plan first.");
  // SAFETY: written by engine.plan.
  const s = JSON.parse(summary) as Reviewed;
  return { create: s.create, update: s.update, replace: s.replace, delete: s.delete, spec: createHash("sha256").update(planned).digest("hex") };
}

/** Why the plan about to be applied is not the one reviewed, or undefined when it is. */
export function reviewDifference(reviewed: Reviewed, now: Reviewed): string | undefined {
  if (reviewed.spec !== now.spec) return "the spec changed after it was reviewed";
  for (const kind of ["create", "update", "replace", "delete"] as const) {
    const a = [...reviewed[kind]].sort().join(",");
    if (a !== [...now[kind]].sort().join(",")) return `the resources to ${kind} are not the ones reviewed (the cluster changed since)`;
  }
  return undefined;
}

/** The plan id of the saved plan, when it is the one reviewed; refuses otherwise. */
export async function planIdIfReviewed(dir: string, reviewedFile: string): Promise<string> {
  // SAFETY: written by plan --save-review.
  const reviewed = JSON.parse(await readFile(reviewedFile, "utf8")) as Reviewed;
  const why = reviewDifference(reviewed, await reviewedPlan(dir));
  if (why) throw new SpecError(`Not applied: ${why}. Review the new plan in its pull request or run, and apply that one.`);
  // SAFETY: written by engine.plan.
  return (JSON.parse(await readFile(path.join(dir, "plan-summary.json"), "utf8")) as { planId: string }).planId;
}
