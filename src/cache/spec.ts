import { readFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { CATALOG } from "../catalog.js";
import { Name, requiredError, SpecError } from "../spec.js";

/**
 * The cache: what a deployment downloads, kept in the provider's account while
 * the infrastructure exists, so a cluster is created again without downloading
 * it again (docs/cache.md): the Talos image the machines boot from and, with
 * `registry`, the container images they pull.
 * Its spec is a file of its own, because every cluster that uses it points to it:
 *
 *   cache:
 *     name: cache
 *     provider: digitalocean
 *     regions: [nyc3]
 *     registry: {}
 */

const CACHE_PROVIDERS = ["digitalocean"] as const;
const TalosVersion = z.string().regex(/^v\d+\.\d+\.\d+$/, "must be a Talos version such as v1.11.0");

const CacheSchema = z.strictObject({
  cache: z.strictObject({
    name: Name,
    provider: z.enum(CACHE_PROVIDERS),
    /** Where the image is kept: a cluster only boots from it in one of them. */
    regions: z.array(z.string().min(1)).min(1),
    /** One image per version. The one stardust installs by default, when not given. */
    talosVersions: z.array(TalosVersion).min(1).default([CATALOG.talosVersion]),
    /**
     * A machine of its own that keeps a copy of the container images the
     * clusters pull (registry.ts), on a volume of `disk` GiB, in the first of
     * `regions`. A volume can grow but not shrink.
     */
    registry: z.strictObject({ disk: z.number().int().min(10).max(1000).default(20) }).optional(),
  }),
});

/** `kind` tells it from a cluster and from a witness where one of the three is taken (credentials.ts). */
export type Cache = z.infer<typeof CacheSchema>["cache"] & { kind: "cache" };

/** Whether the text of a spec file is a cache's. */
export const isCacheText = (text: string): boolean => /^cache:\s*$/m.test(text);

export function parseCache(text: string): Cache {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (err) {
    throw new SpecError(`The cache spec is not valid YAML: ${(err as Error).message}`);
  }
  const result = CacheSchema.safeParse(raw, { error: requiredError });
  if (!result.success) {
    const lines = result.error.issues.map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new SpecError(`Invalid cache spec:\n${lines.join("\n")}`);
  }
  const { cache } = result.data;
  const twice = (list: string[]) => list.find((v, i) => list.indexOf(v) !== i);
  const repeated = twice(cache.regions) ?? twice(cache.talosVersions);
  if (repeated) throw new SpecError(`Invalid cache spec:\n- '${repeated}' is listed twice.`);
  return { ...cache, kind: "cache" };
}

/**
 * The name of the image of a Talos version in the account. It does not carry the
 * name of the cache, so a cluster finds it knowing only its version: an account
 * has one cache per provider.
 */
export const cacheImageName = (talosVersion: string): string => `stardust-talos-${talosVersion}`;

/** The OpenTofu variable of a cluster that carries the machine configuration of the mirrors (registry.ts), or nothing. */
export const MIRROR_VAR = "registry_mirrors";

/** Where the plan of a cluster reads the mirrors from: a file OpenTofu loads by itself, next to its configuration. */
export const MIRROR_VARS = "cache.auto.tfvars.json";

/**
 * The mirrors of a cluster for the agent of its autoscaler, which plans inside
 * the cluster and has no such file: as the environment variable OpenTofu reads.
 * Empty when the cluster has no mirrors.
 */
export async function mirrorEnv(clusterDir: string): Promise<Record<string, string>> {
  const text = await readFile(path.join(clusterDir, MIRROR_VARS), "utf8").catch(() => undefined);
  if (text === undefined) return {};
  // SAFETY: stardust writes this file (cache/index.ts) with this one key.
  const value = (JSON.parse(text) as Record<string, string>)[MIRROR_VAR];
  return value ? { [`TF_VAR_${MIRROR_VAR}`]: value } : {};
}

/** What DigitalOcean charges to keep a custom image, per GiB a month, and about what a Talos image takes (0.23 GiB, measured on 2026-12-07). */
export const CACHE_IMAGE = { monthlyPerGiB: 0.06, gib: 0.25 };
