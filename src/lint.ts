import { appWarnings } from "./apps.js";
import { AGENT_KNOWS_AWS, CATALOG } from "./catalog.js";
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
  if (spec.provider === "aws" && !AGENT_KNOWS_AWS && spec.pools.some((p) => p.autoscale)) {
    findings.push({ level: "error", message: "Autoscaling is not available on AWS yet: the agent that runs it in the cluster comes from an image that does not know AWS. Give the pool a fixed count (no autoscale) for now; docs/aws.md says when it changes." });
  }
  // Without sshKeys the cluster gets an SSH key of its own (compile.ts): DigitalOcean asks for one on custom images.
  if (spec.controlPlane.count === 1) {
    findings.push({ level: "warning", message: "Single control plane node: the cluster stops being manageable if that machine fails. Use 3 for production." });
  }
  if (expandLbs(spec).some((lb) => lb.kind === "api")) {
    if (spec.provider === "hetzner") {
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
  for (const message of [noCacheHint(spec), ...unhealthyTraffic(spec)]) if (message) findings.push({ level: "warning", message });
  return findings;
}

/**
 * With traffic between two clusters, each is asked over HTTPS whether it works, at the app's
 * healthcheck or at "/". A "/" that redirects (to a login, say) or is slow can send every visitor
 * to the other cluster, or keep them on one that is down.
 */
function unhealthyTraffic(spec: Spec): string[] {
  if (!(spec.pair ?? spec.standby)?.traffic) return [];
  return (spec.apps ?? [])
    .filter((a) => (a.domain || a.domains?.length) && !a.healthcheck)
    .map((a) => `App '${a.name}' has no healthcheck: the traffic between the two clusters asks for "/" to tell whether this cluster works, and a "/" that redirects or is slow can move every visitor. Give it a path that answers 200 quickly, such as healthcheck: /up in Laravel.`);
}

/**
 * A cluster of a pair or a standby is created more than once in its account (and
 * again after a loss): on DigitalOcean, a cache spares each first apply the
 * upload of the Talos image. The design skill once left it out of such a spec.
 */
function noCacheHint(spec: Spec): string | undefined {
  if (spec.cache || spec.provider !== "digitalocean" || !(spec.pair || spec.standby)) return undefined;
  return `No cache: as one of a pair or a standby, this cluster is created more than once in the account, and each first apply uploads the Talos image (2 to 5 minutes). A cache spec (cache: <file>, regions: [${spec.region}]) keeps it in the account for cents a month; see docs/cache.md.`;
}
