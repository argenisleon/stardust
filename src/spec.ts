import YAML from "yaml";
import { z } from "zod";

export const PROVIDERS = ["hetzner", "vultr", "digitalocean"] as const;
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

export function expandNodes(spec: Spec): Node[] {
  const nodes: Node[] = [];
  for (let i = 1; i <= spec.controlPlane.count; i++) nodes.push(makeNode(spec.name, "cp", spec, i, spec.controlPlane.size));
  for (const pool of spec.pools) {
    for (let i = 1; i <= pool.count; i++) nodes.push(makeNode(spec.name, pool.name, spec, i, pool.size));
  }
  return nodes;
}

export function expandLbs(spec: Spec): Lb[] {
  const lbs: Lb[] = [];
  const cp = spec.controlPlane;
  if (cp.count > 1) {
    lbs.push({
      key: "lb_api", name: `${spec.name}-api`, kind: "api", group: "cp",
      provider: spec.provider, region: spec.region, ports: [{ listen: 6443, target: 6443 }],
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
