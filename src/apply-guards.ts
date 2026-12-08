/**
 * What `apply` refuses to do unless told to in so many words. A plan says
 * these things as warnings, and a warning can be read past: by a person in a
 * hurry, or by an agent that calls apply right after plan. So apply checks
 * them itself, for the command line and the MCP server alike, and each one
 * that loses something has its own option, as `volumes` in destroy.
 */

/** What the person who applies accepted, beyond the plan id. */
export interface ApplyAllow {
  /** Resize, replace or delete running machines all at once (`--allow-offline`). */
  offline?: boolean;
  /** Delete the databases of a cluster that lost a failover, to copy them again (`--replace-databases`). */
  replaceDatabases?: boolean;
}

interface Changes {
  update: string[];
  replace: string[];
  delete: string[];
}

const MACHINE = /^(hcloud_server|vultr_instance|digitalocean_droplet|google_compute_instance)\./;

/** The machines a plan resizes, replaces or deletes: they exist, so they may be serving. */
export const machinesChanged = (c: Changes): string[] => [...c.update, ...c.replace, ...c.delete].filter((a) => MACHINE.test(a));

/** How long the address Vultr downloads the Talos image from is valid (talos-image.ts). */
const IMAGE_ADDRESS_MS = 60 * 60_000;

/** Why apply refuses a plan that changes running machines, or undefined when it does not or it was allowed. */
export function offlineRefusal(c: Changes, allow: ApplyAllow): string | undefined {
  const machines = machinesChanged(c);
  if (!machines.length || allow.offline) return undefined;
  return [
    `Not applied: this plan resizes, replaces or deletes running machines all at once (${machines.join(", ")}), which takes their workloads offline. Nothing was changed.`,
    "To make the same change one node at a time, keeping the cluster online, use rollout.",
    "To apply it as it is (a cluster nobody uses yet, or one whose first apply was cut off), run apply again with the same plan id and --allow-offline (allowOffline: true in the MCP tool).",
  ].join("\n");
}

/**
 * How long any plan can be applied. What was reviewed describes the cluster as
 * it was then: a day later it has usually changed, and whoever approved it may
 * no longer mean it.
 */
const PLAN_VALID_MS = 24 * 60 * 60_000;

/** When a plan made at that moment stops being accepted: sooner when it creates Vultr's image. */
export const planExpiry = (planned: number, image: boolean): string => new Date(planned + (image ? IMAGE_ADDRESS_MS : PLAN_VALID_MS)).toISOString();

/** Why apply refuses a plan that expired, or undefined while it is valid. */
export function expiredRefusal(expires: string, now: number): string | undefined {
  if (now < Date.parse(expires)) return undefined;
  return `Not applied: this plan expired at ${expires}. A plan is valid for a day, since the cluster and what was approved may have changed; and for an hour when it creates the Talos image in Vultr, whose address stops working then. Nothing was changed. Run plan again, review it and apply that one.`;
}

/** Why a standby refuses to delete its databases from before a failover: said before the machines, or by its step after them. */
export function replaceRefusal(cluster: string, main: string, dbs: string[], machinesDone: boolean): string {
  return [
    `Not done: '${main}' took over from '${cluster}' in a failover, so following it first deletes ${dbs.join(", ")} of '${cluster}', disks included, and copies them again from '${main}'. Anything '${cluster}' wrote after the failover is lost, and it cannot be undone.`,
    machinesDone
      ? "If that is what is wanted, plan again and apply that plan with --replace-databases (replaceDatabases: true in the MCP tool)."
      : "Nothing was changed. If that is what is wanted, run apply again with the same plan id and --replace-databases (replaceDatabases: true in the MCP tool).",
  ].join("\n");
}

/** The volume that keeps the metrics of a witness, on each provider that has telemetry (witness/machines.ts). */
const METRICS_VOLUMES = ["digitalocean_volume.telemetry", "vultr_block_storage.telemetry", "google_compute_disk.telemetry"];

/** Whether a plan of the witness deletes the volume that keeps the metrics (replacing it deletes it too). */
export const losesMetrics = (c: { replace: string[]; delete: string[] }): boolean => [...c.replace, ...c.delete].some((a) => METRICS_VOLUMES.includes(a));

/** Why the witness refuses a plan that deletes its metrics, or undefined when it does not or it was allowed. */
export function metricsRefusal(c: { replace: string[]; delete: string[] }, allowed: boolean): string | undefined {
  if (!losesMetrics(c) || allowed) return undefined;
  return [
    "Not applied: this plan deletes the volume of the metrics, and every metric kept on it is lost. Nothing was changed.",
    "A volume can grow but not shrink: to keep the metrics, give telemetry.disk back its size (or put telemetry back) and plan again.",
    "To delete them, run the apply again with the same plan id and --delete-metrics (deleteMetrics: true in the MCP tool).",
  ].join("\n");
}
