import { access, rm } from "node:fs/promises";
import path from "node:path";
import * as engine from "./engine.js";
import { SpecError } from "./spec.js";
import * as state from "./state.js";

/**
 * What changed in the provider's account outside stardust since the last apply
 * or rollout: a firewall rule added in the panel, a machine resized or deleted
 * by hand. OpenTofu reads every resource of the state from the provider and
 * compares (a refresh-only plan); nothing is changed, neither the resources nor
 * the state. `plan` would then show how apply puts them back as the spec says.
 */

export interface Drifted {
  address: string;
  /** "deleted" when the resource is gone from the provider's account. */
  kind: "changed" | "deleted";
  /** The attributes that differ, for a changed one. */
  fields: string[];
}

interface Shown {
  resource_drift?: { address: string; mode?: string; change: { actions: string[]; before?: Record<string, unknown> | null; after?: Record<string, unknown> | null } }[];
}

/** The resources a refresh-only plan found changed, from `tofu show -json` of it. Data sources are read again every time: not drift. */
export function driftOf(shown: Shown): Drifted[] {
  return (shown.resource_drift ?? [])
    .filter((d) => d.mode !== "data" && !d.address.startsWith("data."))
    .map((d) => {
      if (d.change.actions.includes("delete") || !d.change.after) return { address: d.address, kind: "deleted" as const, fields: [] };
      const before = d.change.before ?? {};
      const after = d.change.after;
      const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
      return { address: d.address, kind: "changed" as const, fields: keys.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).sort() };
    });
}

export function describeDrift(cluster: string, drifted: Drifted[]): string {
  if (!drifted.length) return `Nothing of cluster '${cluster}' changed outside stardust: the provider's account matches its last apply or rollout.`;
  const line = (d: Drifted) => `  - ${d.address}: ${d.kind === "deleted" ? "deleted outside stardust" : `changed${d.fields.length ? ` (${d.fields.join(", ")})` : ""}`}`;
  return [
    `${drifted.length} resource(s) of cluster '${cluster}' changed outside stardust since its last apply or rollout:`,
    ...drifted.map(line),
    "Nothing was changed. If the change was on purpose, put it in the spec; otherwise plan shows how apply would put it back as the spec says (or rollout, for machines that run).",
  ].join("\n");
}

export interface DriftDeps {
  tofu: (dir: string, args: string[]) => Promise<string>;
}

const PLAN = "drift.bin";

/** Reads the cluster's resources from the provider and says what changed outside stardust. Changes nothing. */
export async function checkDrift(dir: string, deps: DriftDeps = { tofu: engine.tofu }): Promise<string> {
  const applied = await engine.loadApplied(dir);
  if (!applied) throw new SpecError("There is no cluster with that name deployed from here, so there is nothing to compare.");
  // The configuration of the last plan; only its providers matter to a refresh-only plan.
  if (!(await access(path.join(dir, "main.tf.json")).then(() => true, () => false))) await engine.write(applied, dir);
  await state.init(dir, deps.tofu);
  try {
    // Without the lock: it writes nothing, and must not stop the autoscaler from writing meanwhile.
    await deps.tofu(dir, ["plan", "-refresh-only", "-input=false", "-no-color", "-lock=false", `-out=${PLAN}`]);
    // SAFETY: the JSON of `tofu show` has this shape; a missing list is read as no drift.
    const shown = JSON.parse(await deps.tofu(dir, ["show", "-json", PLAN])) as Shown;
    return describeDrift(applied.name, driftOf(shown));
  } finally {
    await rm(path.join(dir, PLAN), { force: true });
  }
}
