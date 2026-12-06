import * as engine from "./engine.js";
import { saveReview, takeReview } from "./reviewed.js";
import { SpecError } from "./spec.js";
import { describeVolumes, storageInstalled, volumeApi, type Volume, type VolumeChoice } from "./storage.js";

/**
 * Destroying from the MCP server goes in two steps, like plan and apply:
 * previewDestroy says what would be deleted and returns an id, and
 * destroyReviewed deletes only with that id, while it is fresh. So an agent
 * cannot delete a cluster the user has not seen described.
 */
export interface DestroyDeps {
  /** What OpenTofu would delete: the resources in the state. */
  resources: (dir: string) => Promise<string[]>;
  /** The cluster's disks, or undefined when they cannot be listed. */
  volumes: (cluster: string) => Promise<Volume[] | undefined>;
  destroy: (dir: string, volumes: VolumeChoice) => Promise<string>;
  now: () => number;
}

const defaults: DestroyDeps = {
  resources: async (dir) => (await engine.tofu(dir, ["state", "list"])).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("data.")),
  volumes: (cluster) => volumeApi(cluster).list().catch(() => undefined),
  destroy: (dir, volumes) => engine.destroy(dir, volumes),
  now: () => Date.now(),
};

function volumesText(volumes: Volume[] | undefined): string {
  if (volumes === undefined) return "Its disks could not be listed (is STARDUST_CSI_TOKEN saved?). To go on anyway, destroy with volumes: keep; any disks stay, still charged.";
  if (!volumes.length) return "It has no disks.";
  return `It has ${volumes.length} disk(s), with the data of its apps and databases:\n${describeVolumes(volumes)}\nDestroy needs volumes: keep (they stay, still charged) or volumes: delete (they and their data are gone).`;
}

export async function previewDestroy(dir: string, deps: DestroyDeps = defaults): Promise<{ id: string; text: string }> {
  const spec = await engine.loadApplied(dir);
  if (!spec) throw new SpecError("There is no cluster with that name deployed from here, so there is nothing to destroy.");
  const resources = await deps.resources(dir);
  // The applied spec lacks storage when platform_apply installed it on a running cluster.
  const volumes = spec.platform?.storage || (await storageInstalled(dir)) ? await deps.volumes(spec.name) : [];
  const id = await saveReview(dir, "destroy", spec.name, deps);
  // Talos resources are settings kept in the state, not things in the provider's account.
  const cloud = resources.filter((r) => !r.startsWith("talos_"));
  const settings = resources.length - cloud.length;
  const text = [
    `Destroying cluster '${spec.name}' deletes ${cloud.length} resource(s) in the provider's account, and every app running in it stops:`,
    ...cloud.map((r) => `  - ${r}`),
    ...(settings ? [`  and ${settings} Talos setting(s) of the cluster.`] : []),
    volumesText(volumes),
    `This cannot be undone. The id ${id} is valid for 15 minutes.`,
  ].join("\n");
  return { id, text };
}

export async function destroyReviewed(dir: string, id: string, volumes: VolumeChoice, deps: DestroyDeps = defaults): Promise<string> {
  const spec = await engine.loadApplied(dir);
  await takeReview(dir, "destroy", id, spec?.name, deps);
  try {
    return await deps.destroy(dir, volumes);
  } catch (err) {
    // The engine speaks to the command line; here the choice is the volumes argument.
    const message = (err as Error).message.replace(/--keep-volumes/g, "volumes: keep").replace(/--delete-volumes/g, "volumes: delete");
    throw new SpecError(`${message}${/volumes: (keep|delete)/.test(message) ? " Run destroy_plan again for a new id." : ""}`);
  }
}
