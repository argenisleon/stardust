import YAML from "yaml";
import { z } from "zod";

export const PROVIDERS = ["hetzner", "vultr", "digitalocean", "gcp"] as const;
export type Provider = (typeof PROVIDERS)[number];

export const SIZES = ["small", "medium", "large"] as const;
export type Size = (typeof SIZES)[number];

const Name = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,30}$/, "lowercase letters, digits and hyphens; must start with a letter");

const Ipv4Cidr = z
  .string()
  .regex(/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/, "must be an IPv4 CIDR such as 203.0.113.7/32");

const Port = z.number().int().min(1).max(65535);

const LoadBalancer = z.object({
  ports: z.array(z.object({ listen: Port, target: Port }).strict()).min(1),
}).strict();

const ControlPlane = z.object({
  size: z.enum(SIZES).default("small"),
  count: z.union([z.literal(1), z.literal(3), z.literal(5)]).default(1),
}).strict();

const Pool = z.object({
  name: Name,
  size: z.enum(SIZES).default("small"),
  count: z.number().int().min(0).max(100),
  loadBalancer: LoadBalancer.optional(),
  /**
   * Lets the cluster add and remove nodes of this pool on its own, within these
   * bounds, according to the pods waiting for room. `count` is then only the
   * size at the first deployment.
   */
  autoscale: z.object({ min: z.number().int().min(1).max(100), max: z.number().int().min(1).max(100) }).strict().optional(),
}).strict();

export const SpecSchema = z
  .object({
    name: Name,
    /** A cluster lives in a single provider and region; run one cluster per provider. */
    provider: z.enum(PROVIDERS),
    region: z.string().min(1),
    talosVersion: z.string().regex(/^v\d+\.\d+\.\d+$/).optional(),
    kubernetesVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
    /** Who may reach the Talos API (50000) and the Kubernetes API (6443). */
    adminCidrs: z.array(Ipv4Cidr).min(1),
    controlPlane: ControlPlane,
    pools: z.array(Pool).default([]),
    providers: z
      .object({
        hetzner: z.object({ imageSelector: z.string().default("os=talos") }).strict().optional(),
        digitalocean: z.object({ sshKeys: z.array(z.string()).default([]) }).strict().optional(),
        /** `zone` defaults to `<region>-a`; `image` is the name of the Talos image uploaded to the project. */
        gcp: z.object({ zone: z.string().optional(), image: z.string().optional() }).strict().optional(),
      })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((spec, ctx) => {
    const seen = new Set<string>();
    spec.pools.forEach((pool, i) => {
      if (pool.name === "cp") {
        ctx.addIssue({ code: "custom", path: ["pools", i, "name"], message: "'cp' is reserved for the control plane" });
      }
      if (seen.has(pool.name)) {
        ctx.addIssue({ code: "custom", path: ["pools", i, "name"], message: `duplicate pool name '${pool.name}'` });
      }
      seen.add(pool.name);
      if (pool.autoscale) {
        const { min, max } = pool.autoscale;
        if (min > max) ctx.addIssue({ code: "custom", path: ["pools", i, "autoscale"], message: "min must not be greater than max" });
        else if (pool.count < min || pool.count > max) {
          ctx.addIssue({ code: "custom", path: ["pools", i, "count"], message: `count must be between autoscale.min (${min}) and autoscale.max (${max})` });
        }
      }
    });
  });

export type Spec = z.infer<typeof SpecSchema>;
export type Pool = Spec["pools"][number];

export class SpecError extends Error {}

export function parseSpec(text: string): Spec {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (err) {
    throw new SpecError(`Spec is not valid YAML: ${(err as Error).message}`);
  }
  const result = SpecSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new SpecError(`Invalid spec:\n${lines.join("\n")}`);
  }
  return result.data;
}

export function stringifySpec(spec: Spec): string {
  return YAML.stringify(spec);
}

export interface Node {
  /** Identifier safe for OpenTofu resource names and Mermaid ids. */
  key: string;
  name: string;
  role: "controlplane" | "worker";
  /** Pool name, or "cp" for the control plane. */
  group: string;
  provider: Provider;
  region: string;
  size: Size;
  /** Kept out of its load balancer, during a rollout, because it is about to go down. */
  detached?: boolean;
}

export interface Lb {
  key: string;
  name: string;
  kind: "api" | "pool";
  group: string;
  provider: Provider;
  region: string;
  ports: { listen: number; target: number }[];
}

const ident = (s: string) => s.replace(/-/g, "_");

/** Builds the node at 1-based `index` of a group ("cp" or a pool name). */
export function makeNode(cluster: string, group: string, place: { provider: Provider; region: string }, index: number, size: Size): Node {
  return {
    key: `${ident(group)}_${index}`, name: `${cluster}-${group}-${index}`,
    role: group === "cp" ? "controlplane" : "worker", group,
    provider: place.provider, region: place.region, size,
  };
}

/** Node numbers that exist in each autoscaled pool, as recorded in the state. */
export type Members = Record<string, number[]>;

/**
 * The nodes of a cluster. A fixed pool has nodes 1..count. An autoscaled pool
 * has whatever nodes the autoscaler left it with, given by `members`; without
 * that (before the first deployment) it starts with 1..count.
 */
export function expandNodes(spec: Spec, members: Members = {}): Node[] {
  const nodes: Node[] = [];
  for (let i = 1; i <= spec.controlPlane.count; i++) nodes.push(makeNode(spec.name, "cp", spec, i, spec.controlPlane.size));
  for (const pool of spec.pools) {
    const known = pool.autoscale ? members[pool.name] : undefined;
    const indices = known ? [...known].sort((a, b) => a - b) : Array.from({ length: pool.count }, (_, k) => k + 1);
    for (const i of indices) nodes.push(makeNode(spec.name, pool.name, spec, i, pool.size));
  }
  return nodes;
}

/** Reads pool membership out of OpenTofu resource addresses such as `hcloud_server.web_3`. */
export function membersFromState(spec: Spec, addresses: string[]): Members {
  const members: Members = {};
  for (const pool of spec.pools.filter((p) => p.autoscale)) {
    const found = addresses.flatMap((address) => {
      const m = /^(hcloud_server|vultr_instance|digitalocean_droplet|google_compute_instance)\.(.+)_(\d+)$/.exec(address.trim());
      return m && m[2] === ident(pool.name) ? [Number(m[3])] : [];
    });
    members[pool.name] = found.sort((a, b) => a - b);
  }
  return members;
}

/** Stable identifier Kubernetes and the autoscaler use for a machine. */
export const providerId = (cluster: string, nodeName: string) => `stardust://${cluster}/${nodeName}`;

/** Google's TCP proxy load balancer only listens on a fixed set of ports, which does not include 6443. */
const API_LB_PORT: Partial<Record<Provider, number>> = { gcp: 443 };

export function expandLbs(spec: Spec): Lb[] {
  const lbs: Lb[] = [];
  const cp = spec.controlPlane;
  if (cp.count > 1) {
    lbs.push({
      key: "lb_api", name: `${spec.name}-api`, kind: "api", group: "cp",
      provider: spec.provider, region: spec.region, ports: [{ listen: API_LB_PORT[spec.provider] ?? 6443, target: 6443 }],
    });
  }
  for (const pool of spec.pools) {
    if (pool.loadBalancer && pool.count > 0) {
      lbs.push({
        key: `lb_${ident(pool.name)}`, name: `${spec.name}-${pool.name}`, kind: "pool", group: pool.name,
        provider: spec.provider, region: spec.region, ports: pool.loadBalancer.ports,
      });
    }
  }
  return lbs;
}
