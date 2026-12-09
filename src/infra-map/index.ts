import { addCluster } from "./cluster.js";
import { collect, type Collection, type ReadText } from "./collect.js";
import type { Ctx, External } from "./context.js";
import { GraphBuilder, type InfraMap, type MapEdge, type MapNode } from "./graph.js";
import { addCache, addClusterLinks, addExternal, addMissing, addWitness } from "./links.js";
import { liveFacts, realLiveIO, type LiveFacts, type LiveIO } from "./live.js";
import { toMapMermaid } from "./mermaid.js";

/**
 * The map of a deployment (infra_map, `stardust map`): every cluster the
 * specs given lead to, their witnesses and caches, and how they connect,
 * as a graph (JSON) and as a Mermaid flowchart. Read-only: the base map comes
 * from the specs alone; `live` adds what the clusters deployed from here say.
 */

export type { External } from "./context.js";
export type { InfraMap } from "./graph.js";

export interface MapOptions {
  /** overview: clusters, witnesses, caches and the edges between them; full (default): apps and platform too. */
  detail?: "overview" | "full";
  live?: boolean;
  external?: External[];
  read?: ReadText;
  liveIO?: LiveIO;
}

/** The whole graph, apps and platform included. */
export function buildMap(col: Collection, opts: { live?: LiveFacts; external?: External[] } = {}): InfraMap {
  const ctx: Ctx = { g: new GraphBuilder(), col, ...(opts.live ? { live: opts.live } : {}) };
  const items = [...col.items.values()];
  for (const l of items) if (l.kind === "cluster") addCluster(ctx, l.file, l.spec);
  for (const l of items) {
    if (l.kind === "witness") addWitness(ctx, l.witness, l.file);
    if (l.kind === "cache") addCache(ctx, l.cache, l.file);
    if (l.kind === "missing") addMissing(ctx, l.file, l.reason);
  }
  for (const l of items) if (l.kind === "cluster") addClusterLinks(ctx, l.file, l.spec);
  for (const e of opts.external ?? []) addExternal(ctx, e);
  return { detail: "full", nodes: ctx.g.nodes, edges: ctx.g.edges, warnings: ctx.g.warnings };
}

const INNER = new Set(["app", "database", "redis", "volumes"]);

/** The map without what is inside the clusters: an edge from an app to outside its cluster starts at the cluster instead. */
export function overview(map: InfraMap): InfraMap {
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  const clusterOf = (id: string): string | undefined => {
    for (let n = byId.get(id); n; n = n.parent ? byId.get(n.parent) : undefined) if (n.kind === "cluster") return n.id;
    return undefined;
  };
  const machinesOf = (cluster: string | undefined) => map.nodes.find((n) => n.kind === "machines" && n.parent === cluster)?.id;
  const inner = (id: string) => INNER.has(byId.get(id)!.kind);
  const edges: MapEdge[] = [];
  for (const e of map.edges) {
    if (!inner(e.from) && !inner(e.to)) {
      edges.push(e);
      continue;
    }
    const [from, to] = [inner(e.from) ? machinesOf(clusterOf(e.from)) : e.from, inner(e.to) ? machinesOf(clusterOf(e.to)) : e.to];
    if (!from || !to || clusterOf(from) === clusterOf(to)) continue;
    if (!edges.some((x) => x.from === from && x.to === to && x.kind === e.kind)) edges.push({ from, to, kind: e.kind, ...(e.dashed ? { dashed: true } : {}) });
  }
  const nodes: MapNode[] = map.nodes.filter((n) => !INNER.has(n.kind));
  return { ...map, detail: "overview", nodes, edges };
}

/** The map of the specs in these files and every spec they point to. */
export async function infraMap(files: string[], opts: MapOptions = {}): Promise<InfraMap> {
  const col = await collect(files, opts.read);
  const live = opts.live ? await liveFacts(col, opts.liveIO ?? realLiveIO) : undefined;
  const full = buildMap(col, { ...(live ? { live } : {}), ...(opts.external ? { external: opts.external } : {}) });
  return opts.detail === "overview" ? overview(full) : full;
}

/** The map for a person or an agent: the diagram in a mermaid block, and what could not be drawn. */
export function formatMap(map: InfraMap): string {
  const warnings = map.warnings.length ? `\n\nWarnings:\n${map.warnings.map((w) => `- ${w}`).join("\n")}` : "";
  return "```mermaid\n" + toMapMermaid(map) + "\n```" + warnings;
}

export { toMapMermaid };
