import { CATALOG, instanceFor } from "./catalog.js";
import { expandLbs, expandNodes, type Node, type Spec } from "./spec.js";

/** The classes of the diagrams: of one cluster here, and of the whole deployment in infra-map/. */
export const PALETTE = {
  cp: "fill:#dbeafe,stroke:#1d4ed8,color:#0f172a",
  worker: "fill:#dcfce7,stroke:#15803d,color:#0f172a",
  lb: "fill:#fef3c7,stroke:#b45309,color:#0f172a",
  added: "fill:#bbf7d0,stroke:#15803d,stroke-width:3px,stroke-dasharray:6 3,color:#0f172a",
  resized: "fill:#fde68a,stroke:#b45309,stroke-width:3px,color:#0f172a",
} as const;

export interface Highlight {
  added?: string[];
  removed?: string[];
  resized?: string[];
}

/**
 * Renders the spec as a Mermaid flowchart. The diagram is derived from the
 * spec, never hand-written, so it always matches what would be deployed.
 * `highlight` marks nodes touched by a scaling change.
 */
export function toMermaid(spec: Spec, highlight: Highlight = {}): string {
  const nodes = expandNodes(spec);
  const lbs = expandLbs(spec);
  const out: string[] = ["flowchart TB"];
  const talos = spec.talosVersion ?? CATALOG.talosVersion;

  out.push(`  admin(["Admin<br/>${spec.adminCidrs.join(", ")}"])`);
  if (lbs.some((l) => l.kind === "pool")) out.push(`  internet(["Internet"])`);
  out.push(`  subgraph cluster["Cluster ${spec.name} · Talos ${talos} · ${CATALOG.providers[spec.provider].label} ${spec.region}"]`);

  for (const lb of lbs) {
    const ports = lb.ports.map((p) => (p.listen === p.target ? `${p.listen}` : `${p.listen}→${p.target}`)).join(", ");
    out.push(`    ${lb.key}{{"${lb.kind === "api" ? "API load balancer" : `Load balancer ${lb.group}`}<br/>:${ports}"}}:::lb`);
  }
  const groups = new Map<string, Node[]>();
  for (const n of nodes) groups.set(n.group, [...(groups.get(n.group) ?? []), n]);
  for (const [group, groupNodes] of groups) {
    const scaling = spec.pools.find((p) => p.name === group)?.autoscale;
    const title = group === "cp" ? "Control plane" : `Pool ${group}${scaling ? ` · autoscales ${scaling.min}–${scaling.max}` : ""}`;
    out.push(`    subgraph group_${group.replace(/-/g, "_")}["${title}"]`);
    for (const n of groupNodes) {
      const t = instanceFor(n.provider, n.size);
      const cls = highlight.added?.includes(n.key) ? "added" : highlight.resized?.includes(n.key) ? "resized" : n.role === "controlplane" ? "cp" : "worker";
      out.push(`      ${n.key}["${n.name}<br/>${n.size} · ${t.type}<br/>${t.vcpu} vCPU · ${t.ramGb} GB"]:::${cls}`);
    }
    out.push("    end");
  }
  out.push("  end");

  const apiLb = lbs.find((l) => l.kind === "api");
  const cps = nodes.filter((n) => n.role === "controlplane");
  if (apiLb) {
    out.push(`  admin -->|"6443"| ${apiLb.key}`);
    for (const cp of cps) out.push(`  ${apiLb.key} --> ${cp.key}`);
  } else if (cps[0]) {
    out.push(`  admin -->|"6443 · 50000"| ${cps[0].key}`);
  }
  for (const lb of lbs.filter((l) => l.kind === "pool")) {
    out.push(`  internet --> ${lb.key}`);
    for (const n of nodes.filter((x) => x.group === lb.group)) out.push(`  ${lb.key} --> ${n.key}`);
  }

  out.push(...Object.entries(PALETTE).map(([name, style]) => `  classDef ${name} ${style}`));
  return out.join("\n");
}
