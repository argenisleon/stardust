/**
 * The map of a deployment as a graph: what other tools read (the JSON of
 * infra_map), and what mermaid.ts draws. Nodes of kind `cloud` and `cluster`
 * hold others (their `parent`) and are drawn as subgraphs.
 */

export type NodeKind =
  | "cloud" | "cluster" | "machines" | "lb" | "app" | "database" | "redis" | "volumes"
  | "visitors" | "traffic" | "witness" | "cache" | "monitor" | "external" | "missing";

export interface MapNode {
  id: string;
  kind: NodeKind;
  /** What the diagram shows: the first line is the name. */
  lines: string[];
  parent?: string;
  attributes: Record<string, unknown>;
}

export type EdgeKind = "visit" | "traffic" | "dns" | "serves" | "uses" | "calls" | "replication" | "telemetry" | "monitor" | "image";

export interface MapEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  label?: string;
  /** A standby or backup path: drawn dashed. */
  dashed?: boolean;
  /** Both ways, as a pair whose main cluster is not known. */
  both?: boolean;
}

export interface InfraMap {
  detail: "overview" | "full";
  nodes: MapNode[];
  edges: MapEdge[];
  /** What could not be drawn: a spec that is missing, an app that names a database the platform does not have. */
  warnings: string[];
}

/** Builds the graph: ids safe for Mermaid from keys that say what each node is. */
export class GraphBuilder {
  readonly nodes: MapNode[] = [];
  readonly edges: MapEdge[] = [];
  readonly warnings: string[] = [];
  private readonly ids = new Map<string, string>();
  private readonly taken = new Set<string>();

  /** The id of a key, given once: letters, digits and _ only, never a Mermaid keyword. */
  id(key: string): string {
    const known = this.ids.get(key);
    if (known) return known;
    const base = `n_${key.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`;
    let id = base;
    for (let i = 2; this.taken.has(id); i++) id = `${base}_${i}`;
    this.ids.set(key, id);
    this.taken.add(id);
    return id;
  }

  has(key: string): boolean {
    return this.ids.has(key) && this.nodes.some((n) => n.id === this.ids.get(key));
  }

  /** Adds the node of a key once; the id either way. */
  node(key: string, node: Omit<MapNode, "id">): string {
    const exists = this.has(key);
    const id = this.id(key);
    if (!exists) this.nodes.push({ id, ...node });
    return id;
  }

  edge(e: MapEdge): void {
    if (this.edges.some((x) => x.from === e.from && x.to === e.to && x.kind === e.kind)) return;
    this.edges.push(e);
  }
}

/** A list of host names as one short line: the first and how many more. */
export const shortList = (items: string[]): string => (items.length > 1 ? `${items[0]} +${items.length - 1}` : (items[0] ?? ""));
