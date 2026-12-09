import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { losesMetrics, metricsRefusal } from "../apply-guards.js";
import { EngineError, plannedChanges, tofu, tofuDestroy } from "../engine.js";
import { pingKey, type Endpoint } from "../monitor/check.js";
import { SpecError } from "../spec.js";
import { compileWitness, witnessCost } from "./compile.js";
import { witnessSettings, type Witness } from "./spec.js";

/**
 * Creating, changing and deleting the witness, as plan and apply do for a
 * cluster: a saved plan, applied only by its id. Its state stays on disk next
 * to the clusters' (.stardust/witness-<name>), so it is run from the same place.
 */

export const witnessDir = (w: Witness, base = process.cwd()): string => path.join(base, ".stardust", `witness-${w.name}`);

const PLAN = "plan.bin";
const hash = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 16);

export interface WitnessPlan {
  planId: string;
  create: string[];
  update: string[];
  replace: string[];
  delete: string[];
  notes: string[];
}

/** Saves a plan of the witness. Its settings come from the environment now, not when it is applied. */
export async function planWitness(w: Witness, env: Record<string, string | undefined> = process.env, dir = witnessDir(w)): Promise<WitnessPlan> {
  const settings = witnessSettings(env, w);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "main.tf.json"), JSON.stringify(compileWitness(w), null, 2));
  await tofu(dir, ["init", "-input=false", "-no-color"]);
  // Into the saved plan, not into a file: OpenTofu reads TF_VAR_ variables from its environment.
  process.env.TF_VAR_settings = settings.file;
  try {
    await tofu(dir, ["plan", "-input=false", "-no-color", "-lock-timeout=10m", `-out=${PLAN}`]);
  } finally {
    delete process.env.TF_VAR_settings;
  }
  const plan: WitnessPlan = { planId: await hash(path.join(dir, PLAN)), ...(await plannedChanges(dir, PLAN)), notes: [] };
  const cost = witnessCost(w);
  plan.notes.push(`Cost: about ${cost.monthly.toFixed(2)} ${cost.currency} per month (${cost.lines.join("; ")}).`);
  plan.notes.push(`Alerts by ${settings.channels.join(", and by ")}.`);
  plan.notes.push(...telemetryNotes(w, plan));
  if (plan.replace.some((a) => /^(hcloud_server|vultr_instance|digitalocean_droplet|google_compute_instance)\./.test(a))) {
    plan.notes.push("The machine is replaced: for about 3 minutes nobody watches the clusters. Its address and certificate stay, so the clusters need no change.");
  }
  return plan;
}

/** What deleting the witness takes with it, in one sentence for the CLI and the MCP. */
export const removalNote = (w: Witness): string =>
  `its machine, address and certificate${w.telemetry ? ", and the volume with every metric the clusters sent to it (they cannot be recovered)" : ""}. The clusters that report to it stop being watched${w.telemetry ? " and stop sending metrics" : ""}`;

/**
 * The logs and their room: an estimate, from VictoriaLogs compressing plain lines about ten times.
 * Logs grow faster than metrics, and how fast depends on the apps more than on the cluster.
 */
const logsNote = (retention: number, disk: number): string =>
  `Logs: VictoriaLogs keeps every pod's logs ${retention} days on the same volume, in at most half of it (${Math.floor(disk / 2)} GiB); past that the oldest days go first. Rule of thumb, an estimate: a small cluster whose apps log a line per request takes about 100 MiB a day on the volume, 1 GiB a day for one that logs much more; ${retention} days of 3 small clusters take about ${Math.ceil((3 * 0.1 * retention) * 10) / 10} GiB. The witness alerts when the volume is nearly full. logs: false keeps none.`;

/** What the plan does to telemetry: above all, whether the metrics are lost. */
function telemetryNotes(w: Witness, plan: WitnessPlan): string[] {
  const notes: string[] = [];
  if (losesMetrics(plan)) {
    notes.push("WARNING: the volume of the metrics is deleted, and every metric kept on it is lost. A volume can grow but not shrink: give telemetry.disk back its size to keep it. Applying this plan is refused unless it is given --delete-metrics (deleteMetrics: true in the MCP tool).");
  }
  if (w.telemetry) notes.push(`Telemetry: VictoriaMetrics keeps the metrics ${w.telemetry.retention} days on a volume of ${w.telemetry.disk} GiB; Grafana shows them. Then each cluster gets platform: { telemetry: { witness: <this file> } }.`);
  if (w.telemetry?.logs) notes.push(logsNote(w.telemetry.logs.retention, w.telemetry.disk));
  return notes;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Applies the saved plan, then waits for the server to answer. One that deletes the metrics, only when told to.
 * `specFile` goes in the inventory of what this computer deployed.
 */
export async function applyWitness(w: Witness, planId: string, allow: { deleteMetrics?: boolean; specFile?: string } = {}, dir = witnessDir(w), wait = { tries: 60, ms: 10_000 }): Promise<string> {
  let actual: string;
  try {
    actual = await hash(path.join(dir, PLAN));
  } catch {
    throw new EngineError("No saved plan of the witness. Run stardust witness <file> first.");
  }
  if (actual !== planId) throw new EngineError(`Plan id mismatch: the saved plan is ${actual}, not ${planId}. Plan again and review it.`);
  const refusal = metricsRefusal(await plannedChanges(dir, PLAN), !!allow.deleteMetrics);
  if (refusal) throw new EngineError(refusal);
  await tofu(dir, ["apply", "-input=false", "-no-color", "-lock-timeout=10m", PLAN]);
  const inventory = await import("../inventory/registry.js");
  await inventory.recordQuietly(async () => inventory.otherEntry("witness", w, dir, allow.specFile, witnessCost(w)));
  const endpoint = await witnessEndpoint(w, dir);
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(`${endpoint.url}/health`, { tls: { ca: endpoint.ca }, signal: AbortSignal.timeout(10_000) });
      if (res.ok) break;
    } catch {
      // Still booting: cloud-init installs updates and Bun first.
    }
    if (i >= wait.tries) throw new EngineError(`The witness was created at ${endpoint.url} but its server does not answer after ${Math.round((wait.tries * wait.ms) / 60_000)} minutes. Its console shows cloud-init's log.`);
    await sleep(wait.ms);
  }
  return `The witness answers at ${endpoint.url}.`;
}

/** The address and certificate of a witness created from here. */
export async function witnessEndpoint(w: Witness, dir = witnessDir(w)): Promise<Endpoint> {
  let out: { url?: { value: string }; ca?: { value: string } };
  try {
    out = JSON.parse(await tofu(dir, ["output", "-json", "-no-color"])) as typeof out;
  } catch {
    out = {};
  }
  if (!out.url?.value || !out.ca?.value) throw new SpecError(`Witness '${w.name}' is not created from here (${dir}). Run stardust witness <file> where it was created, or create it.`);
  return { url: out.url.value, ca: out.ca.value };
}

/** Asks the witness to send a test alert through every channel it has. */
export async function testWitness(w: Witness, password: string, dir = witnessDir(w), request: typeof fetch = fetch): Promise<string> {
  const endpoint = await witnessEndpoint(w, dir);
  const res = await request(`${endpoint.url}/test-alert`, {
    method: "POST", headers: { authorization: `Bearer ${pingKey(password)}` }, tls: { ca: endpoint.ca }, signal: AbortSignal.timeout(60_000),
  });
  if (res.status === 403) throw new SpecError("The witness has a key made from another STARDUST_BACKUP_PASSWORD. Plan and apply it again with this one.");
  if (!res.ok) throw new SpecError(`The witness could not send the test alert (HTTP ${res.status}): its log says why (journalctl -u stardust-witness).`);
  return "The witness sent a test alert through every channel it has.";
}

/** Deletes the witness: its machine, address and certificate. */
export async function destroyWitness(w: Witness, dir = witnessDir(w)): Promise<string> {
  const out = await tofuDestroy(dir);
  await (await import("../inventory/registry.js")).forgetQuietly("witness", dir);
  return out;
}
