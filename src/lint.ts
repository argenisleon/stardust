import { appWarnings } from "./apps.js";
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
  const info = CATALOG.providers[spec.provider];
  if (!info.regions.includes(spec.region)) {
    findings.push({ level: "warning", message: `Region '${spec.region}' is not in the stardust catalog for ${info.label}; it is passed through unchecked.` });
  }
  for (const lb of expandLbs(spec)) {
    if (info.noLoadBalancerRegions?.includes(lb.region)) {
      findings.push({ level: "error", message: `Load balancer '${lb.name}': ${info.label} offers no load balancers in region '${lb.region}'.` });
    }
  }
  if (spec.provider === "digitalocean" && !(spec.providers.digitalocean?.sshKeys.length)) {
    findings.push({ level: "error", message: "DigitalOcean nodes need providers.digitalocean.sshKeys (key IDs or fingerprints); DigitalOcean requires one for custom images even though Talos has no SSH." });
  }
  if (spec.cache && spec.pools.some((p) => p.autoscale)) {
    // The agent in the cluster plans with the image of the spec it was given: its released image does not read `cache` yet.
    findings.push({ level: "error", message: "A cluster with autoscaled pools cannot take its Talos image from a cache yet: the autoscaler's agent does not read the cache line until its next image. Take out cache, or autoscale." });
  }
  if (spec.controlPlane.count === 1) {
    findings.push({ level: "warning", message: "Single control plane node: the cluster stops being manageable if that machine fails. Use 3 for production." });
  }
  if (expandLbs(spec).some((lb) => lb.kind === "api")) {
    if (spec.provider === "gcp" || spec.provider === "hetzner") {
      findings.push({ level: "warning", message: `On ${info.label} the load balancer publishes the Kubernetes API to the internet without applying adminCidrs; only its credentials protect it.` });
    }
    if (spec.provider === "vultr") {
      findings.push({ level: "warning", message: "On Vultr the API load balancer is restricted to adminCidrs and the nodes, but this has not been tested: check from another address that it does not answer, over IPv6 too." });
    }
  }
  for (const rule of spec.inbound ?? []) {
    if (rule.from.some((c) => c.endsWith("/0"))) findings.push({ level: "warning", message: `inbound opens port ${rule.port} to the whole internet; list only the addresses that need it.` });
  }
  if (spec.adminCidrs.includes("0.0.0.0/0")) {
    findings.push({ level: "warning", message: "adminCidrs contains 0.0.0.0/0: the Talos API is unauthenticated until a node is configured, so anyone could take over a booting node." });
  }
  if (!nodes.some((n) => n.role === "worker")) {
    findings.push({ level: "warning", message: "No worker nodes: workloads will be scheduled on the control plane." });
  }
  for (const message of appWarnings(spec)) findings.push({ level: "warning", message });
  return findings;
}
