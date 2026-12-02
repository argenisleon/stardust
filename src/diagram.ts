import { CATALOG, instanceFor } from "./catalog.js";
import { expandLbs, expandNodes, type Node, type Spec } from "./spec.js";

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
  out.push(`  subgraph cluster["Cluster ${spec.name} · Talos ${talos} · WireGuard mesh"]`);

  const sites = new Map<string, Node[]>();
  for (const n of nodes) {
    const site = `${n.provider}_${n.region}`;
    sites.set(site, [...(sites.get(site) ?? []), n]);
  }
  for (const lb of lbs) {
    const site = `${lb.provider}_${lb.region}`;
    if (!sites.has(site)) sites.set(site, []);
  }

  for (const [site, siteNodes] of sites) {
    const [provider, region] = site.split(/_(.*)/s) as [keyof typeof CATALOG.providers, string];
    out.push(`    subgraph ${site}["${CATALOG.providers[provider].label} · ${region}"]`);
    for (const lb of lbs.filter((l) => `${l.provider}_${l.region}` === site)) {
      const ports = lb.ports.map((p) => (p.listen === p.target ? `${p.listen}` : `${p.listen}→${p.target}`)).join(", ");
      out.push(`      ${lb.key}{{"${lb.kind === "api" ? "API load balancer" : `Load balancer ${lb.group}`}<br/>:${ports}"}}:::lb`);
    }
    const groups = new Map<string, Node[]>();
    for (const n of siteNodes) groups.set(n.group, [...(groups.get(n.group) ?? []), n]);
    for (const [group, groupNodes] of groups) {
      const title = group === "cp" ? "Control plane" : `Pool ${group}`;
      out.push(`      subgraph ${site}_${group.replace(/-/g, "_")}["${title}"]`);
      for (const n of groupNodes) {
        const t = instanceFor(n.provider, n.size);
        const cls = highlight.added?.includes(n.key) ? "added" : highlight.resized?.includes(n.key) ? "resized" : n.role === "controlplane" ? "cp" : "worker";
        out.push(`        ${n.key}["${n.name}<br/>${n.size} · ${t.type}<br/>${t.vcpu} vCPU · ${t.ramGb} GB"]:::${cls}`);
      }
      out.push("      end");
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
  const siteIds = [...sites.keys()];
  for (let i = 1; i < siteIds.length; i++) out.push(`  ${siteIds[0]} <-. "WireGuard" .-> ${siteIds[i]}`);

  out.push(
    "  classDef cp fill:#dbeafe,stroke:#1d4ed8,color:#0f172a",
    "  classDef worker fill:#dcfce7,stroke:#15803d,color:#0f172a",
    "  classDef lb fill:#fef3c7,stroke:#b45309,color:#0f172a",
    "  classDef added fill:#bbf7d0,stroke:#15803d,stroke-width:3px,stroke-dasharray:6 3,color:#0f172a",
    "  classDef resized fill:#fde68a,stroke:#b45309,stroke-width:3px,color:#0f172a",
  );
  return out.join("\n");
}
