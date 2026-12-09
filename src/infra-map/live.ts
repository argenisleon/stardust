import type { Role } from "../pair.js";
import type { Spec } from "../spec.js";
import type { ClusterView } from "../status.js";
import type { Collection } from "./collect.js";

/**
 * What is really running, for `live: true`: read from the clusters deployed
 * from this folder (.stardust/<name>/kubeconfig), with the same reads as
 * status and plan, never a change. A cluster not deployed from here, or that
 * does not answer, is said so and the map still shows its spec.
 */

export interface LiveCluster {
  deployed: boolean;
  answers: boolean;
  /** Why it does not answer: the first line kubectl said (no address, kubectl missing...). */
  reason?: string;
  nodes?: { ready: number; total: number };
  /** Ready replicas and the ones wanted, per app. */
  apps?: Record<string, { ready: number; want: number }>;
  /** The role in its pair, read as plan reads it; undefined when it could not be told. */
  role?: Role;
  /** Why the role could not be read. */
  roleNote?: string;
}

export type LiveFacts = Record<string, LiveCluster>;

export interface LiveIO {
  /** The view of a cluster deployed from here; undefined when it is not; throws when it does not answer. */
  view: (spec: Spec) => Promise<ClusterView | undefined>;
  /** The role of a cluster of a pair, from both clusters. */
  role: (spec: Spec, file: string) => Promise<Role>;
}

const ready = (n: ClusterView["nodes"][number]) => n.status?.conditions?.find((c) => c.type === "Ready")?.status === "True";

function fromView(v: ClusterView): Pick<LiveCluster, "nodes" | "apps"> {
  const apps: LiveCluster["apps"] = {};
  for (const a of v.apps) apps[a.metadata.name] = { ready: a.status?.readyReplicas ?? 0, want: a.spec?.replicas ?? 0 };
  return { nodes: { ready: v.nodes.filter(ready).length, total: v.nodes.length }, apps };
}

async function roleOf(spec: Spec, file: string, io: LiveIO): Promise<Pick<LiveCluster, "role" | "roleNote">> {
  if (!spec.pair) return {};
  try {
    return { role: await io.role(spec, file) };
  } catch (err) {
    return { roleNote: (err as Error).message.split("\n")[0]!.replace(/ ?Nothing was changed\.$/, "") };
  }
}

async function liveCluster(spec: Spec, file: string, io: LiveIO): Promise<LiveCluster> {
  let view: ClusterView | undefined;
  try {
    view = await io.view(spec);
  } catch (err) {
    const reason = (err as Error).message.split("\n").find((l) => l.trim())?.slice(0, 200) ?? "no answer";
    return { deployed: true, answers: false, reason };
  }
  // Only a cluster that answers says its role: of two not deployed, plan would call each the first, so the main one.
  if (!view) return { deployed: false, answers: false };
  return { deployed: true, answers: true, ...fromView(view), ...(await roleOf(spec, file, io)) };
}

/** Reads every cluster of the collection, all at once. */
export async function liveFacts(col: Collection, io: LiveIO): Promise<LiveFacts> {
  const clusters = [...col.items.values()].flatMap((l) => (l.kind === "cluster" ? [l] : []));
  const read = await Promise.all(clusters.map(async (c) => [c.spec.name, await liveCluster(c.spec, c.file, io)] as const));
  return Object.fromEntries(read);
}

/** The real reads: kubectl with the kubeconfig of this folder, and the role as plan reads it. */
export const realLiveIO: LiveIO = {
  view: async (spec) => {
    const engine = await import("../engine.js");
    const dir = engine.workdir(spec);
    if (!(await engine.loadApplied(dir))) return undefined;
    const { clusterView } = await import("../status.js");
    return clusterView((args) => engine.kubectl(dir, args));
  },
  role: async (spec, file) => {
    const path = await import("node:path");
    const { resolvePair } = await import("../pair.js");
    return (await resolvePair(spec, path.dirname(file))).decision!.role;
  },
};
