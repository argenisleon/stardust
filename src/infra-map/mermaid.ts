import { PALETTE } from "../diagram.js";
import type { InfraMap, MapEdge, MapNode, NodeKind } from "./graph.js";

/**
 * Draws the map as a Mermaid flowchart that renders on GitHub and in funny:
 * a subgraph per cloud and, in it, one per cluster; short labels, a second
 * line with <br/>; dashed edges for standby, backup and telemetry paths; the
 * classes of diagram.ts, and a few more for what is not a machine.
 */

const STYLES: Record<string, string> = {
  ...PALETTE,
  stopped: "fill:#f8fafc,stroke:#15803d,stroke-dasharray:6 3,color:#0f172a",
  ext: "fill:#f1f5f9,stroke:#475569,color:#0f172a",
  missing: "fill:#fee2e2,stroke:#b91c1c,color:#0f172a",
};

const BRACKETS: Partial<Record<NodeKind, [string, string]>> = {
  lb: ["{{", "}}"], database: ["[(", ")]"], redis: ["[(", ")]"], volumes: ["[(", ")]"], external: ["[(", ")]"],
  visitors: ["([", "])"], traffic: ["([", "])"], witness: ["[[", "]]"], cache: ["[[", "]]"], monitor: ["[[", "]]"],
};

const CLASSES: Partial<Record<NodeKind, string>> = {
  machines: "cp", lb: "lb", traffic: "lb", app: "worker", database: "cp", redis: "cp", volumes: "cp",
  witness: "ext", cache: "ext", monitor: "ext", external: "ext", missing: "missing",
};

/** Text Mermaid shows as is: quotes, angle brackets and backticks as entities, one line. */
export const escapeLabel = (s: string): string =>
  s.replace(/[\r\n]+/g, " ").replace(/"/g, "#quot;").replace(/</g, "#lt;").replace(/>/g, "#gt;").replace(/`/g, "#96;");

const label = (n: MapNode): string => n.lines.map(escapeLabel).join("<br/>");

function classOf(n: MapNode): string | undefined {
  if (n.kind === "app" && n.attributes.stopped === true) return "stopped";
  return CLASSES[n.kind];
}

function nodeLine(n: MapNode, indent: string): string {
  const [open, close] = BRACKETS[n.kind] ?? ["[", "]"];
  const cls = classOf(n);
  return `${indent}${n.id}${open}"${label(n)}"${close}${cls ? `:::${cls}` : ""}`;
}

const isGroup = (n: MapNode) => n.kind === "cloud" || n.kind === "cluster";

function renderNodes(nodes: MapNode[], parent: string | undefined, depth: number, out: string[]): void {
  const indent = "  ".repeat(depth + 1);
  for (const n of nodes.filter((x) => x.parent === parent)) {
    if (!isGroup(n)) {
      out.push(nodeLine(n, indent));
      continue;
    }
    out.push(`${indent}subgraph ${n.id}["${label(n)}"]`);
    renderNodes(nodes, n.id, depth + 1, out);
    out.push(`${indent}end`);
  }
}

function arrow(e: MapEdge): string {
  if (e.dashed) return e.both ? "<-.->" : "-.->";
  return e.both ? "<-->" : "-->";
}

const edgeLine = (e: MapEdge): string => `  ${e.from} ${arrow(e)}${e.label ? `|"${escapeLabel(e.label)}"|` : ""} ${e.to}`;

/** The flowchart of a map, without the ``` fence. */
export function toMapMermaid(map: InfraMap): string {
  const out = ["flowchart TB"];
  // Visitors first: the diagram reads from them down.
  const nodes = [...map.nodes.filter((n) => n.kind === "visitors"), ...map.nodes.filter((n) => n.kind !== "visitors")];
  renderNodes(nodes, undefined, 0, out);
  out.push(...map.edges.map(edgeLine));
  const used = new Set(map.nodes.map(classOf).filter((c): c is string => !!c));
  out.push(...Object.entries(STYLES).filter(([name]) => used.has(name)).map(([name, style]) => `  classDef ${name} ${style}`));
  return out.join("\n");
}
