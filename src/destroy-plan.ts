import * as engine from "./engine.js";
import { saveReview, takeReview } from "./reviewed.js";
import { SpecError, type Spec } from "./spec.js";
import { describeVolumes, storageInstalled, storageProvider, storageRegion, volumeApi, type Volume, type VolumeChoice } from "./storage.js";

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
  volumes: (cluster: string, dir: string, spec: Spec) => Promise<Volume[] | undefined>;
  destroy: (dir: string, volumes: VolumeChoice) => Promise<string>;
  now: () => number;
  /** Whether the cluster's API answers; when it does not, destroy cannot tell whether volumes were installed from elsewhere. */
  answers: (dir: string) => Promise<boolean>;
  /** What destroy would change in Cloudflare's load balancers first, when the cluster has them in front. */
  traffic: (spec: Spec, dir: string) => Promise<string[]>;
}

const defaults: DestroyDeps = {
  resources: async (dir) => (await engine.tofu(dir, ["state", "list"])).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("data.")),
  volumes: async (cluster, dir, spec) => volumeApi(cluster, undefined, undefined, await storageProvider(dir, spec), await storageRegion(dir, spec)).list().catch(() => undefined),
  destroy: (dir, volumes) => engine.destroy(dir, volumes),
  now: () => Date.now(),
  answers: (dir) => engine.kubectl(dir, ["get", "--raw", "/readyz", "--request-timeout=10s"]).then(() => true, () => false),
  traffic: (spec, dir) => engine.releaseTrafficOf(spec, dir, false),
};

/** The providers whose clusters may have disks stardust does not keep in the state. */
const HAS_VOLUMES = new Set<Spec["provider"]>(["digitalocean", "vultr", "aws"]);

function volumesText(volumes: Volume[] | undefined): string {
  if (volumes === undefined) return "Whether it has disks cannot be told: the cluster does not answer, or its disks could not be listed (is STARDUST_CSI_TOKEN saved?). Destroy needs volumes: keep to go on; any disks stay, still charged, and can be deleted in the provider's panel.";
  if (!volumes.length) return "It has no disks.";
  return `It has ${volumes.length} disk(s), with the data of its apps and databases:\n${describeVolumes(volumes)}\nDestroy needs volumes: keep (they stay, still charged) or volumes: delete (they and their data are gone).`;
}

/**
 * The disks to show. Without volumes installed from here, a DigitalOcean, Vultr or AWS cluster
 * that does not answer may still have them (installed from another computer):
 * destroy then needs a choice, so say so now.
 */
async function disksOf(spec: Spec, dir: string, deps: DestroyDeps): Promise<Volume[] | undefined> {
  if (spec.platform?.storage || (await storageInstalled(dir))) return deps.volumes(spec.name, dir, spec);
  if (!HAS_VOLUMES.has(spec.provider) || (await deps.answers(dir))) return [];
  return deps.volumes(spec.name, dir, spec);
}

export async function previewDestroy(dir: string, deps: DestroyDeps = defaults): Promise<{ id: string; text: string }> {
  const spec = await engine.loadApplied(dir);
  if (!spec) throw new SpecError("There is no cluster with that name deployed from here, so there is nothing to destroy.");
  const resources = await deps.resources(dir).catch((err: Error) => {
    throw new SpecError(`The state of '${spec.name}' could not be read (${err.message.split("\n")[0]}). If the cluster is gone, run restore_state_plan and restore_state, then destroy_plan again.`);
  });
  // The applied spec lacks storage when platform_apply installed it on a running cluster.
  const volumes = await disksOf(spec, dir, deps);
  const traffic = await deps.traffic(spec, dir);
  const id = await saveReview(dir, "destroy", spec.name, deps);
  // Talos resources are settings kept in the state, not things in the provider's account.
  const cloud = resources.filter((r) => !r.startsWith("talos_") && !r.startsWith("terraform_data."));
  const settings = resources.length - cloud.length;
  const text = [
    `Destroying cluster '${spec.name}' deletes ${cloud.length} resource(s) in the provider's account, and every app running in it stops:`,
    ...cloud.map((r) => `  - ${r}`),
    ...(settings ? [`  and ${settings} Talos setting(s) of the cluster.`] : []),
    volumesText(volumes),
    ...traffic,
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
    const message = (err as Error).message.replace(/--keep-volumes/g, "volumes: keep").replace(/--delete-volumes/g, "volumes: delete").replace(/run restore-state and then destroy again/g, "run restore_state_plan and restore_state, then destroy_plan again");
    throw new SpecError(`${message}${/volumes: (keep|delete)/.test(message) ? " Run destroy_plan again for a new id." : ""}`);
  }
}
