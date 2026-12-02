import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { compile } from "./compile.js";
import type { Spec } from "./spec.js";

const run = promisify(execFile);
const TOFU = process.env.STARDUST_TOFU ?? "tofu";

export class EngineError extends Error {}

async function tofu(dir: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await run(TOFU, args, { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (e.code === "ENOENT") throw new EngineError(`OpenTofu not found ('${TOFU}'). Install it or set STARDUST_TOFU to its path.`);
    throw new EngineError(`tofu ${args[0]} failed:\n${e.stderr || e.stdout || e.message}`);
  }
}

/** State and generated configuration live in one directory per cluster. */
export function workdir(spec: Spec, base = process.cwd()): string {
  return path.join(base, ".stardust", spec.name);
}

export async function write(spec: Spec, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "main.tf.json");
  await writeFile(file, JSON.stringify(compile(spec), null, 2) + "\n");
  return file;
}

/** Checks the generated configuration against the provider schemas. Needs no credentials. */
export async function validate(spec: Spec, dir: string): Promise<void> {
  await write(spec, dir);
  await tofu(dir, ["init", "-input=false", "-no-color"]);
  await tofu(dir, ["validate", "-no-color"]);
}

export interface PlanSummary {
  /** Hash of the saved plan; `apply` only accepts this exact plan. */
  planId: string;
  create: string[];
  update: string[];
  replace: string[];
  delete: string[];
}

const planFile = (dir: string) => path.join(dir, "plan.bin");
const hash = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 16);

export async function plan(spec: Spec, dir: string): Promise<PlanSummary> {
  await write(spec, dir);
  await tofu(dir, ["init", "-input=false", "-no-color"]);
  await tofu(dir, ["plan", "-input=false", "-no-color", "-out=plan.bin"]);
  const shown = JSON.parse(await tofu(dir, ["show", "-json", "plan.bin"])) as {
    resource_changes?: { address: string; change: { actions: string[] } }[];
  };
  const summary: PlanSummary = { planId: await hash(planFile(dir)), create: [], update: [], replace: [], delete: [] };
  for (const rc of shown.resource_changes ?? []) {
    const a = rc.change.actions;
    if (a.includes("create") && a.includes("delete")) summary.replace.push(rc.address);
    else if (a.includes("create")) summary.create.push(rc.address);
    else if (a.includes("update")) summary.update.push(rc.address);
    else if (a.includes("delete")) summary.delete.push(rc.address);
  }
  return summary;
}

/** Applies a previously reviewed plan and nothing else. */
export async function apply(dir: string, planId: string): Promise<string> {
  let actual: string;
  try {
    actual = await hash(planFile(dir));
  } catch {
    throw new EngineError("No saved plan found. Run plan first.");
  }
  if (actual !== planId) {
    throw new EngineError(`Plan id mismatch: the saved plan is ${actual}, not ${planId}. Run plan again and review it.`);
  }
  return tofu(dir, ["apply", "-input=false", "-no-color", "plan.bin"]);
}
