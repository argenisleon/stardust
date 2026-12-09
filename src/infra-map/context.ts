import path from "node:path";
import { CATALOG } from "../catalog.js";
import type { Spec } from "../spec.js";
import { refOf as ref, type Collection, type Loaded } from "./collect.js";
import type { GraphBuilder } from "./graph.js";
import type { LiveFacts } from "./live.js";

/** Something the apps use that stardust does not run, named in the call: `apps` link to it (every cluster when none). */
export interface External {
  name: string;
  note?: string;
  apps?: string[];
}

export interface Ctx {
  g: GraphBuilder;
  col: Collection;
  live: LiveFacts | undefined;
}

/** The key of the node others point to for a file: a cluster's machines, a witness, a cache, or a spec that could not be read. */
export function anchorKey(l: Loaded): string {
  if (l.kind === "cluster") return `cluster/${l.spec.name}/machines`;
  if (l.kind === "witness") return `witness/${l.witness.name}`;
  if (l.kind === "cache") return `cache/${l.cache.name}`;
  return `missing/${path.basename(l.file)}`;
}

/** The id of the anchor of a referenced file, which collect always loaded. */
export const anchorOf = (ctx: Ctx, file: string): string => ctx.g.id(anchorKey(ctx.col.items.get(file)!));

export const loadedAt = (ctx: Ctx, file: string): Loaded => ctx.col.items.get(file)!;

/** The name of the cluster in a file, or the file's name when it could not be read. */
export function nameAt(ctx: Ctx, file: string): string {
  const l = loadedAt(ctx, file);
  return l.kind === "cluster" ? l.spec.name : path.basename(file);
}

export const clusterAt = (ctx: Ctx, file: string): Spec | undefined => {
  const l = loadedAt(ctx, file);
  return l.kind === "cluster" ? l.spec : undefined;
};


const CLOUD_LABEL: Record<string, string> = { cloudflare: "Cloudflare", outside: "Outside stardust" };

/** The subgraph of a provider (or Cloudflare, or what stardust does not run). */
export function cloudOf(g: GraphBuilder, provider: string): string {
  const label = CLOUD_LABEL[provider] ?? CATALOG.providers[provider as keyof typeof CATALOG.providers]?.label ?? provider;
  return g.node(`cloud/${provider}`, { kind: "cloud", lines: [label], attributes: { provider } });
}

export type RoleKind = "main" | "standby" | "cold-standby" | "pair";

export interface ClusterRole {
  kind?: RoleKind;
  text?: string;
  /** Its apps without a port are stopped: a standby. */
  stopsWorkers?: "yes" | "when-standby";
}

/** The clusters whose standby section names this file as their main one. */
const standbysOf = (ctx: Ctx, file: string): Spec[] =>
  [...ctx.col.items.values()].flatMap((l) => (l.kind === "cluster" && l.spec.standby && ref(l.file, l.spec.standby.of) === file ? [l.spec] : []));

/** Whether another cluster sends this one's visitors, with the traffic of its pair or standby section. */
export const trafficFromOther = (ctx: Ctx, file: string): boolean =>
  [...ctx.col.items.values()].some((l) => {
    if (l.kind !== "cluster" || !(l.spec.pair?.traffic ?? l.spec.standby?.traffic)) return false;
    return ref(l.file, l.spec.pair?.with ?? l.spec.standby!.of) === file;
  });

function pairRole(ctx: Ctx, file: string, spec: Spec): ClusterRole {
  const other = nameAt(ctx, ref(file, spec.pair!.with));
  const live = ctx.live?.[spec.name]?.role;
  if (live === "main") return { kind: "main", text: `main · pair with ${other}` };
  if (live === "standby") return { kind: "standby", text: `standby · pair with ${other}`, stopsWorkers: "yes" };
  return { kind: "pair", text: `pair with ${other}`, stopsWorkers: "when-standby" };
}

/** The role of a cluster as the specs say it, and the clusters when `live` read them. */
export function roleOf(ctx: Ctx, file: string, spec: Spec): ClusterRole {
  if (spec.pair) return pairRole(ctx, file, spec);
  if (spec.standby) {
    const main = nameAt(ctx, ref(file, spec.standby.of));
    return spec.standby.cold ? { kind: "cold-standby", text: `cold standby of ${main}`, stopsWorkers: "yes" } : { kind: "standby", text: `standby of ${main}`, stopsWorkers: "yes" };
  }
  const standbys = standbysOf(ctx, file);
  return standbys.length ? { kind: "main", text: `main of ${standbys.map((s) => s.name).join(", ")}` } : {};
}
