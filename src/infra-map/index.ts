import { addCluster } from "./cluster.js";
import { collect, type Collection, type Loaded, type ReadText } from "./collect.js";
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

/** A witness, a cache, or a spec that could not be read. */
function addOther(ctx: Ctx, l: Loaded): void {
  if (l.kind === "witness") addWitness(ctx, l.witness, l.file);
  else if (l.kind === "cache") addCache(ctx, l.cache, l.file);
  else if (l.kind === "missing") addMissing(ctx, l.file, l.reason);
}

/** The whole graph, apps and platform included: the clusters first, then what they point to, then the edges. */
function buildMap(col: Collection, live: LiveFacts | undefined, external: External[]): InfraMap {
  const ctx: Ctx = { g: new GraphBuilder(), col, live };
  const items = [...col.items.values()];
  const clusters = items.flatMap((l) => (l.kind === "cluster" ? [l] : []));
  for (const c of clusters) addCluster(ctx, c.file, c.spec);
  for (const l of items) addOther(ctx, l);
  for (const c of clusters) addClusterLinks(ctx, c.file, c.spec);
  for (const e of external) addExternal(ctx, e);
  return { detail: "full", nodes: ctx.g.nodes, edges: ctx.g.edges, warnings: ctx.g.warnings };
}

const INNER = new Set(["app", "database", "redis", "volumes"]);

/** Where the nodes of a map sit: the cluster each is in, and the machines node that stands for that cluster. */
class Places {
  private readonly byId: Map<string, MapNode>;
  constructor(private readonly nodes: MapNode[]) {
    this.byId = new Map(nodes.map((n) => [n.id, n]));
  }

  clusterOf(id: string): string | undefined {
    for (let n = this.byId.get(id); n; n = n.parent ? this.byId.get(n.parent) : undefined) if (n.kind === "cluster") return n.id;
    return undefined;
  }

  inner(id: string): boolean {
    return INNER.has(this.byId.get(id)!.kind);
  }

  /** The node itself, or the machines of its cluster when it is inside one. */
  outer(id: string): string | undefined {
    if (!this.inner(id)) return id;
    const cluster = this.clusterOf(id);
    return this.nodes.find((n) => n.kind === "machines" && n.parent === cluster)?.id;
  }
}

/** An edge of the overview: one that touched an app or a database starts or ends at its cluster; none inside one cluster. */
function collapse(e: MapEdge, at: Places): MapEdge | undefined {
  if (!at.inner(e.from) && !at.inner(e.to)) return e;
  const [from, to] = [at.outer(e.from), at.outer(e.to)];
  if (!from || !to || at.clusterOf(from) === at.clusterOf(to)) return undefined;
  const edge: MapEdge = { from, to, kind: e.kind };
  if (e.dashed) edge.dashed = true;
  return edge;
}

/** The map without what is inside the clusters: an edge from an app to outside its cluster starts at the cluster instead. */
function overview(map: InfraMap): InfraMap {
  const at = new Places(map.nodes);
  const edges: MapEdge[] = [];
  for (const e of map.edges) {
    const c = collapse(e, at);
    if (c && !edges.some((x) => x.from === c.from && x.to === c.to && x.kind === c.kind)) edges.push(c);
  }
  return { ...map, detail: "overview", nodes: map.nodes.filter((n) => !INNER.has(n.kind)), edges };
}

/** The map of the specs in these files and every spec they point to. */
export async function infraMap(files: string[], opts: MapOptions = {}): Promise<InfraMap> {
  const col = await collect(files, opts.read);
  const live = opts.live ? await liveFacts(col, opts.liveIO ?? realLiveIO) : undefined;
  const full = buildMap(col, live, opts.external ?? []);
  return opts.detail === "overview" ? overview(full) : full;
}

/** The map for a person or an agent: the diagram in a mermaid block, and what could not be drawn. */
export function formatMap(map: InfraMap): string {
  const warnings = map.warnings.length ? `\n\nWarnings:\n${map.warnings.map((w) => `- ${w}`).join("\n")}` : "";
  return "```mermaid\n" + toMapMermaid(map) + "\n```" + warnings;
}

export { toMapMermaid };
