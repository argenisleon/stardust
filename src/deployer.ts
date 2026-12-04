import { parseImage, pinned } from "./registry.js";

/**
 * Runs in the cluster and deploys the new images of its applications: each
 * application follows a tag in the registry, and when the tag points to
 * another image its deployment is changed to it. The cluster asks the
 * registry, so nothing outside needs to reach the cluster.
 */

export const FOLLOW = {
  namespace: "stardust-apps",
  /** On every object of an application, with its name. */
  label: "stardust.dev/app",
  /** On a deployment: the image reference it follows. */
  annotation: "stardust.dev/image",
  container: "app",
  registry: "ghcr.io",
  /** Where the deployer finds the registry token, when the images are private. */
  authFile: "/etc/stardust/registry/.dockerconfigjson",
  intervalMs: 60_000,
};

export interface Followed {
  name: string;
  /** The reference it follows, such as ghcr.io/owner/app:latest. */
  follows: string;
  /** The image its pods run now. */
  current: string;
}

/** Reads the applications out of a list of deployments, as the Kubernetes API returns it. */
export function followedApps(list: string): Followed[] {
  const items = (JSON.parse(list) as { items?: any[] }).items ?? [];
  return items.flatMap((d) => {
    const follows = d.metadata?.annotations?.[FOLLOW.annotation];
    const current = (d.spec?.template?.spec?.containers ?? []).find((c: { name: string }) => c.name === FOLLOW.container)?.image;
    return follows && current && !d.metadata.deletionTimestamp ? [{ name: d.metadata.name as string, follows, current }] : [];
  });
}

/** Changes only the image, so Kubernetes replaces the pods one by one. */
export const imagePatch = (image: string) => ({ spec: { template: { spec: { containers: [{ name: FOLLOW.container, image }] } } } });

export interface DeployerDeps {
  list(): Promise<Followed[]>;
  digest(image: string): Promise<string>;
  setImage(name: string, image: string): Promise<void>;
  log(message: string): void;
}

/**
 * One look at the registry. A problem with one application does not stop the
 * others; `problems` remembers them between looks, so each is logged once.
 */
export async function syncApps(deps: DeployerDeps, problems = new Map<string, string>()): Promise<string[]> {
  const updated: string[] = [];
  for (const app of await deps.list()) {
    try {
      const ref = parseImage(app.follows);
      // Pinned in the spec: only the `apps` command changes it.
      if (ref.digest) continue;
      const wanted = pinned(ref, await deps.digest(app.follows));
      if (wanted !== app.current) {
        await deps.setImage(app.name, wanted);
        deps.log(`${app.name}: deploying ${wanted}`);
        updated.push(app.name);
      }
      if (problems.delete(app.name)) deps.log(`${app.name}: working again`);
    } catch (err) {
      const message = (err as Error).message.split("\n")[0]!;
      if (problems.get(app.name) !== message) deps.log(`${app.name}: ${message}`);
      problems.set(app.name, message);
    }
  }
  return updated;
}
