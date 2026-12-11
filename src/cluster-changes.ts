import path from "node:path";
import * as engine from "./engine.js";
import type { Kubectl } from "./ingress.js";
import { saveReview, takeReview } from "./reviewed.js";
import { readSecretsFile } from "./secrets.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * Changes to a running cluster that touch no machine: deploying the apps of the
 * spec again (new images, new variables, apps added or removed) and installing
 * what is missing of its platform (volumes, databases). The command line says
 * what would change and does it with --yes; the MCP server does it in two steps
 * with an id (reviewed.ts). Both go through here, so they say and do the same.
 */

export interface Target {
  spec: Spec;
  /** The spec as it is in its file: a change to it voids the preview. */
  specText: string;
  /** Folder of the spec, from which its secrets files are read. */
  baseDir: string;
}

async function deployed(spec: Spec): Promise<{ dir: string; run: Kubectl }> {
  const dir = engine.workdir(spec);
  if (!(await engine.loadApplied(dir))) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Deploy it first with plan and apply.`);
  return { dir, run: (args, stdin) => engine.kubectl(dir, args, stdin) };
}

/** What the preview was computed from: the spec and every secrets file it names. */
async function inputs(t: Target): Promise<unknown> {
  const files = [...new Set((t.spec.apps ?? []).flatMap((a) => (a.secrets ? [a.secrets] : [])))].sort();
  const sources = [...new Set((t.spec.apps ?? []).flatMap((a) => (a.infisical ? [JSON.stringify(a.infisical)] : [])))].sort();
  const { infisicalVars } = await import("./infisical.js");
  // A change in Infisical after the preview needs a new one, like a change in a file.
  const vaults = await Promise.all(sources.map(async (s) => [s, (await infisicalVars(JSON.parse(s))).digest]));
  return [t.specText, ...(await Promise.all(files.map(async (f) => [f, (await readSecretsFile(path.resolve(t.baseDir, f))) ?? null]))), ...vaults];
}

const idLine = (id: string, tool: string) => `To do it, call ${tool} with the id ${id}, valid for 15 minutes, after the user approves.`;

type Log = (m: string) => void;

/** What deploying the apps again would change. */
export async function describeAppsChange(t: Target): Promise<string[]> {
  const { run } = await deployed(t.spec);
  const { previewApps, registryAuthFor } = await import("./apps.js");
  const lines = (await previewApps(t.spec, run, { baseDir: t.baseDir })).split("\n");
  if (registryAuthFor(t.spec)) lines.push("The registry token would be kept in the cluster, where the apps' namespace can use it to pull images.");
  return lines;
}

export async function deployAppsChange(t: Target, opts: { email?: string; log?: Log } = {}): Promise<string> {
  const { dir, run } = await deployed(t.spec);
  const { deployApps, registryAuthFor } = await import("./apps.js");
  // Of a pair that stands by, its apps without a port stay stopped (pair.ts).
  const { spec } = await (await import("./pair.js")).resolvePair(t.spec, t.baseDir);
  const said = await deployApps(spec, run, { ...opts, auth: registryAuthFor(t.spec), baseDir: t.baseDir });
  await engine.saveAppliedSection(t.spec, dir, "apps");
  return said;
}

export async function previewAppsChange(t: Target): Promise<string> {
  // Without the hint for the command line: here the change is apps_apply.
  const lines = (await describeAppsChange(t)).filter((l) => !l.includes("--yes"));
  lines.push(idLine(await saveReview(engine.workdir(t.spec), "apps", await inputs(t)), "apps_apply"));
  return lines.join("\n");
}

export async function applyAppsChange(t: Target, id: string, opts: { email?: string; log?: Log } = {}): Promise<string> {
  const { dir } = await deployed(t.spec);
  await takeReview(dir, "apps", id, await inputs(t));
  return deployAppsChange(t, opts);
}

/** The spec as this cluster of a pair takes it, once it is known to have a platform and what it needs. */
async function platformOf(t: Target) {
  const { describePlatform, platformNeeds } = await import("./platform.js");
  const pair = await import("./pair.js");
  // Of a pair that stands by: its databases of the pair are copies, which apply makes, not the platform.
  const resolved = await pair.resolvePair(t.spec, t.baseDir);
  if (!describePlatform(resolved.spec).length) throw new SpecError("The spec has no platform section, so there is nothing to install; see docs/apps.md.");
  // Throws, before anything is shown as possible, when a credential it needs is missing.
  platformNeeds(resolved.spec);
  return { resolved, role: pair.describeRole(resolved) };
}

/** What installing the platform would do. It does not need the cluster to say it. */
export async function describePlatformChange(t: Target): Promise<string[]> {
  const { resolved, role } = await platformOf(t);
  const { platformPlan } = await import("./platform.js");
  return [
    ...role,
    `Would install in cluster '${t.spec.name}' what is missing, in these steps, several at once when they do not need each other:`,
    ...platformPlan(resolved.spec),
    "Databases that already exist keep their data and their disk, and none is ever deleted; a PostgreSQL one gets the instances of the spec, if they changed.",
    ...(t.spec.platform?.redis.length ? ["A Redis that already exists only gets the memory of the spec, if it changed: it restarts for a few seconds and keeps its jobs."] : []),
  ];
}

export async function installPlatformChange(t: Target, log?: Log, email?: string): Promise<string> {
  const { resolved, role } = await platformOf(t);
  const { dir, run } = await deployed(t.spec);
  for (const line of role) log?.(line);
  const { applyPlatform } = await import("./platform.js");
  const lines = await applyPlatform(resolved.spec, run, { dir, baseDir: t.baseDir, ...(log ? { log } : {}), ...(email ? { email } : {}) });
  await engine.saveAppliedSection(t.spec, dir, "platform");
  return lines.join("\n");
}

export async function previewPlatformChange(t: Target): Promise<string> {
  const { dir } = await deployed(t.spec);
  return [...(await describePlatformChange(t)), idLine(await saveReview(dir, "platform", await inputs(t)), "platform_apply")].join("\n");
}

export async function applyPlatformChange(t: Target, id: string, email?: string): Promise<string> {
  const { dir } = await deployed(t.spec);
  await takeReview(dir, "platform", id, await inputs(t));
  return installPlatformChange(t, undefined, email);
}
