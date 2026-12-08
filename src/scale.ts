import { downsizeCheck, instanceFor } from "./catalog.js";
import { estimate, type Estimate } from "./cost.js";
import { requiredError, SIZES, SpecError, SpecSchema, type Size, type Spec } from "./spec.js";

export interface ScaleRequest {
  /** Pool name, or "controlPlane". */
  target: string;
  /** Horizontal: new number of nodes. */
  count?: number;
  /** Vertical: new neutral size. */
  size?: Size;
}

export interface ScaleResult {
  spec: Spec;
  changes: string[];
  /** Node keys added or resized, for diagram highlighting. */
  affected: { added: string[]; removed: string[]; resized: string[] };
  before: Estimate;
  after: Estimate;
  warnings: string[];
}

/**
 * Scaling is a pure change to the spec. Horizontal scaling changes `count`,
 * vertical scaling changes `size`; the engine turns the new spec into a plan.
 */
export function scale(spec: Spec, req: ScaleRequest): ScaleResult {
  if (req.count === undefined && req.size === undefined) {
    throw new SpecError("Nothing to scale: give a count (horizontal), a size (vertical), or both.");
  }
  const next: Spec = structuredClone(spec);
  const isCp = req.target === "controlPlane";
  const group = isCp ? next.controlPlane : next.pools.find((p) => p.name === req.target);
  if (!group) {
    const names = ["controlPlane", ...spec.pools.map((p) => p.name)].join(", ");
    throw new SpecError(`Unknown scale target '${req.target}'. Available: ${names}.`);
  }

  const changes: string[] = [];
  const warnings: string[] = [];
  const affected = { added: [] as string[], removed: [] as string[], resized: [] as string[] };
  const prefix = isCp ? "cp" : req.target.replace(/-/g, "_");
  const oldCount = group.count;
  const oldSize = group.size;

  if (req.count !== undefined && !isCp && (group as Spec["pools"][number]).autoscale) {
    throw new SpecError(`Pool '${req.target}' is autoscaled: the cluster decides its node count. Change autoscale.min and autoscale.max in the spec instead.`);
  }
  if (req.count !== undefined && req.count !== oldCount) {
    (group as { count: number }).count = req.count;
    changes.push(`${req.target}: ${oldCount} → ${req.count} nodes (horizontal)`);
    for (let i = Math.min(oldCount, req.count) + 1; i <= Math.max(oldCount, req.count); i++) {
      (req.count > oldCount ? affected.added : affected.removed).push(`${prefix}_${i}`);
    }
    if (req.count < oldCount) {
      warnings.push("Scaling in deletes machines. Use rollout, which drains each node before removing it; a plain apply deletes them with their workloads still running.");
    }
    if (isCp) {
      warnings.push("Changing the control plane count changes etcd membership; do it one step at a time (1 → 3 → 5) and keep a recent etcd snapshot.");
    }
  }

  if (req.size !== undefined && req.size !== oldSize) {
    const down = SIZES.indexOf(req.size) < SIZES.indexOf(oldSize) ? downsizeCheck(next.provider, oldSize, req.size) : {};
    if (down.error) throw new SpecError(down.error);
    group.size = req.size;
    const from = instanceFor(next.provider, oldSize);
    const to = instanceFor(next.provider, req.size);
    changes.push(`${req.target}: ${oldSize} (${from.type}) → ${req.size} (${to.type}) (vertical)`);
    for (let i = 1; i <= Math.min(oldCount, group.count); i++) affected.resized.push(`${prefix}_${i}`);
    warnings.push("Resizing reboots each machine. Use rollout, which resizes one drained node at a time; a plain apply resizes the whole group at once and takes it offline.");
    if (down.warning) warnings.push(down.warning);
  }

  if (changes.length === 0) warnings.push("The spec already matches the request; nothing changes.");

  const checked = SpecSchema.safeParse(next, { error: requiredError });
  if (!checked.success) {
    throw new SpecError(`Scaling would produce an invalid spec: ${checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return { spec: checked.data, changes, affected, before: estimate(spec), after: estimate(checked.data), warnings };
}
