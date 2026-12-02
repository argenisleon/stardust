import { CATALOG } from "./catalog.js";
import { expandLbs, expandNodes, type Spec } from "./spec.js";

export interface Finding {
  level: "error" | "warning";
  message: string;
}

/** Checks that go beyond the schema: things that are valid YAML but will not deploy or are risky. */
export function lint(spec: Spec): Finding[] {
  const findings: Finding[] = [];
  const nodes = expandNodes(spec);
  const groups = [{ name: "controlPlane", ...spec.controlPlane }, ...spec.pools.map((p) => ({ ...p, name: `pool '${p.name}'` }))];

  for (const group of groups) {
    const info = CATALOG.providers[group.provider];
    if (!info.regions.includes(group.region)) {
      findings.push({ level: "warning", message: `${group.name}: region '${group.region}' is not in the stardust catalog for ${info.label}; it is passed through unchecked.` });
    }
  }
  for (const lb of expandLbs(spec)) {
    const info = CATALOG.providers[lb.provider];
    if (info.noLoadBalancerRegions?.includes(lb.region)) {
      findings.push({ level: "error", message: `Load balancer '${lb.name}': ${info.label} offers no load balancers in region '${lb.region}'.` });
    }
  }
  if (nodes.some((n) => n.provider === "digitalocean") && !(spec.providers.digitalocean?.sshKeys.length)) {
    findings.push({ level: "error", message: "DigitalOcean nodes need providers.digitalocean.sshKeys (key IDs or fingerprints); DigitalOcean requires one for custom images even though Talos has no SSH." });
  }
  if (spec.controlPlane.count === 1) {
    findings.push({ level: "warning", message: "Single control plane node: the cluster stops being manageable if that machine fails. Use 3 for production." });
  }
  if (spec.adminCidrs.includes("0.0.0.0/0")) {
    findings.push({ level: "warning", message: "adminCidrs contains 0.0.0.0/0: the Talos API is unauthenticated until a node is configured, so anyone could take over a booting node." });
  }
  if (!nodes.some((n) => n.role === "worker")) {
    findings.push({ level: "warning", message: "No worker nodes: workloads will be scheduled on the control plane." });
  }
  if (new Set(nodes.map((n) => n.provider)).size > 1) {
    findings.push({ level: "warning", message: "Nodes span several providers: they are joined over the KubeSpan WireGuard mesh. This path has not been tested on real clouds yet." });
  }
  return findings;
}
