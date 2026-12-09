import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadCredentials } from "../credentials.js";
import * as engine from "../engine.js";
import { takeInfisicalCredentials } from "../infisical.js";
import { parseSpec, SpecError, type Spec } from "../spec.js";
import type { Witness } from "../witness/spec.js";
import { readRegistry, resolveEntry } from "./registry.js";

/**
 * What a read tool is about, by the path of its spec (specFile) or by its name in the inventory (registry.ts):
 * `cluster: "shop"` instead of knowing where shop's spec is. The folder of its state is the one it was
 * deployed from, which need not be the folder this process runs in.
 */

export interface ByName { specFile?: string; cluster?: string; witness?: string }
export interface ClusterTarget { spec: Spec; baseDir: string; dir: string; specFile?: string }

const both = (a: ByName) => [a.specFile, a.cluster, a.witness].filter((x) => x !== undefined).length > 1;

export async function specFromFile(file: string): Promise<{ spec: Spec; baseDir: string }> {
  const full = path.resolve(file);
  const spec = parseSpec(await readFile(full, "utf8"));
  // The password of the secrets files may be kept in Infisical, in the environment this spec names.
  await takeInfisicalCredentials(spec.credentials?.infisical);
  return { spec, baseDir: path.dirname(full) };
}

/** A cluster by its spec file, or by name: its spec file when it is still there, else the spec last applied. */
export async function clusterTarget(a: ByName): Promise<ClusterTarget> {
  if (both(a)) throw new SpecError("Give one of specFile or cluster, not both.");
  if (a.specFile !== undefined) {
    const t = await specFromFile(a.specFile);
    return { ...t, dir: engine.workdir(t.spec), specFile: path.resolve(a.specFile) };
  }
  if (a.cluster === undefined) throw new SpecError("Give specFile, or cluster: the name of a cluster that inventory lists.");
  const e = await resolveEntry("cluster", a.cluster);
  const fromFile = e.specFile ? await specFromFile(e.specFile).catch(() => undefined) : undefined;
  if (fromFile && fromFile.spec.name === e.name) return { ...fromFile, dir: e.workdir, specFile: e.specFile };
  const applied = await engine.loadApplied(e.workdir);
  if (!applied) throw new SpecError(`Cluster '${e.name}' has neither its spec (${e.specFile ?? "unknown"}) nor an applied spec in ${e.workdir}. Call inventory to see what is there.`);
  await takeInfisicalCredentials(applied.credentials?.infisical);
  return { spec: applied, baseDir: e.specFile ? path.dirname(e.specFile) : e.workdir, dir: e.workdir, ...(e.specFile ? { specFile: e.specFile } : {}) };
}

/** A cluster by file or name, with its credentials loaded: for the tools that ask the provider. */
export async function clusterWithCredentials(a: ByName): Promise<ClusterTarget> {
  const t = await clusterTarget(a);
  await loadCredentials(t.spec);
  return t;
}

/** The folder of state of a witness: the inventory's, else .stardust of this process's folder. */
async function witnessFolder(w: Witness, specFile: string): Promise<string> {
  const entries = (await readRegistry()).filter((e) => e.kind === "witness" && e.name === w.name);
  const exact = entries.find((e) => e.specFile && path.resolve(e.specFile) === path.resolve(specFile)) ?? (entries.length === 1 ? entries[0] : undefined);
  return exact?.workdir ?? (await import("../witness/index.js")).witnessDir(w);
}

async function witnessFromFile(file: string): Promise<{ w: Witness; dir: string }> {
  const { parseWitness } = await import("../witness/spec.js");
  const w = parseWitness(await readFile(path.resolve(file), "utf8"));
  await loadCredentials(w);
  return { w, dir: await witnessFolder(w, file) };
}

/** The witness a cluster sends its telemetry to, from its spec's folder. */
export async function telemetryWitnessFile(t: ClusterTarget): Promise<string> {
  const file = t.spec.platform?.telemetry?.witness;
  if (!file) throw new SpecError(`Cluster '${t.spec.name}' sends no telemetry to a witness (no platform.telemetry in its spec).`);
  return path.resolve(t.baseDir, file);
}

/** A witness by its spec file, by its name, or as the one a cluster sends its telemetry to; with its credentials loaded. */
export async function witnessTarget(a: ByName): Promise<{ w: Witness; dir: string }> {
  if (both(a)) throw new SpecError("Give one of specFile, witness or cluster.");
  if (a.specFile !== undefined) return witnessFromFile(a.specFile);
  if (a.cluster !== undefined) return witnessFromFile(await telemetryWitnessFile(await clusterTarget({ cluster: a.cluster })));
  if (a.witness === undefined) throw new SpecError("Give specFile, witness (the name of a witness that inventory lists) or cluster (one that sends its telemetry to a witness).");
  const e = await resolveEntry("witness", a.witness);
  if (!e.specFile) throw new SpecError(`The spec file of witness '${e.name}' is not known (its state is in ${e.workdir}): give specFile.`);
  const t = await witnessFromFile(e.specFile);
  return { w: t.w, dir: e.workdir };
}
