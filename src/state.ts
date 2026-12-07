import { copyFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Where the OpenTofu state of a cluster lives.
 *
 * The first deployment keeps it on disk, because the cluster does not exist
 * yet. After that it moves into the cluster itself (a Kubernetes secret, with
 * a lease as lock), so the machine that deployed it and the autoscaler inside
 * the cluster work on the same state without any external storage service.
 * A copy is kept on disk after every change, in case the cluster is lost.
 */
export type Backend = "local" | "kubernetes" | "in-cluster";

type Tofu = (dir: string, args: string[]) => Promise<string>;
/** Regenerates main.tf.json for the backend currently recorded in the directory. */
type Rewrite = () => Promise<unknown>;

const NAMESPACE = "kube-system";
const marker = (dir: string) => path.join(dir, "backend.json");
const backupFile = (dir: string) => path.join(dir, "state-backup.json");
const exists = (file: string) => stat(file).then(() => true, () => false);

export async function backendOf(dir: string): Promise<Backend> {
  if (process.env.STARDUST_IN_CLUSTER) return "in-cluster";
  return (await exists(marker(dir))) ? "kubernetes" : "local";
}

/** The `terraform.backend` block for a backend, or undefined for state on disk. */
export function backendBlock(cluster: string, backend: Backend): Record<string, unknown> | undefined {
  if (backend === "local") return undefined;
  const where = backend === "in-cluster" ? { in_cluster_config: true } : { config_path: "kubeconfig" };
  return { kubernetes: { secret_suffix: cluster, namespace: NAMESPACE, ...where } };
}

/** Points OpenTofu at the state on disk without copying anything from the previous backend. */
async function useDisk(dir: string, tofu: Tofu): Promise<void> {
  // OpenTofu remembers the last backend here and would insist on migrating from it.
  await rm(path.join(dir, ".terraform", "terraform.tfstate"), { force: true });
  await tofu(dir, ["init", "-input=false", "-no-color"]);
}

/** Saves a copy of the current state on disk. It contains the cluster secrets. */
export async function backup(dir: string, tofu: Tofu): Promise<void> {
  await writeFile(backupFile(dir), await tofu(dir, ["state", "pull"]), { mode: 0o600 });
}

export async function moveToCluster(dir: string, tofu: Tofu, rewrite: Rewrite): Promise<void> {
  await writeFile(marker(dir), JSON.stringify({ backend: "kubernetes" }) + "\n");
  try {
    await rewrite();
    await tofu(dir, ["init", "-input=false", "-no-color", "-migrate-state", "-force-copy"]);
  } catch (err) {
    // The state on disk is untouched; go back to using it.
    await rm(marker(dir), { force: true });
    await rewrite();
    await useDisk(dir, tofu);
    throw err;
  }
  await backup(dir, tofu);
  // Stale copies left by the migration; the backup above is the one kept current.
  await rm(path.join(dir, "terraform.tfstate"), { force: true });
  await rm(path.join(dir, "terraform.tfstate.backup"), { force: true });
}

/**
 * Runs `tofu init`, first finishing a move into the cluster that was cut off
 * (the process stopped mid-apply): the marker says the cluster holds the state
 * but the state is still on disk, which a finished move deletes. Without this,
 * init refuses to run until someone migrates the state by hand.
 */
export async function init(dir: string, tofu: Tofu): Promise<void> {
  const unfinished = (await exists(marker(dir))) && (await exists(path.join(dir, "terraform.tfstate")));
  if (!unfinished) {
    await tofu(dir, ["init", "-input=false", "-no-color"]);
    return;
  }
  await tofu(dir, ["init", "-input=false", "-no-color", "-migrate-state", "-force-copy"]);
  await backup(dir, tofu);
  await rm(path.join(dir, "terraform.tfstate"), { force: true });
  await rm(path.join(dir, "terraform.tfstate.backup"), { force: true });
}

/** Brings the state back to disk while the cluster is still reachable. */
export async function moveToDisk(dir: string, tofu: Tofu, rewrite: Rewrite): Promise<void> {
  await rm(marker(dir), { force: true });
  try {
    await rewrite();
    await tofu(dir, ["init", "-input=false", "-no-color", "-migrate-state", "-force-copy"]);
  } catch (err) {
    await writeFile(marker(dir), JSON.stringify({ backend: "kubernetes" }) + "\n");
    await rewrite();
    throw err;
  }
}

/** Recovers the state from the copy on disk when the cluster can no longer be reached. */
/** When the copy on disk was written and how many resources it holds, or undefined without one. */
export async function backupInfo(dir: string): Promise<{ at: Date; resources: number } | undefined> {
  const info = await stat(backupFile(dir)).catch(() => undefined);
  if (!info) return undefined;
  const parsed = JSON.parse(await readFile(backupFile(dir), "utf8").catch(() => "{}")) as { resources?: unknown[] };
  return { at: info.mtime, resources: parsed.resources?.length ?? 0 };
}

export async function restoreFromBackup(dir: string, tofu: Tofu, rewrite: Rewrite): Promise<void> {
  if (!(await exists(backupFile(dir)))) throw new Error("There is no state backup on disk for this cluster.");
  JSON.parse(await readFile(backupFile(dir), "utf8")); // refuse a truncated backup before touching anything
  await rm(marker(dir), { force: true });
  await rewrite();
  await copyFile(backupFile(dir), path.join(dir, "terraform.tfstate"));
  await useDisk(dir, tofu);
}
