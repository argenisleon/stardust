import { logTarget, readLogs, targetPods, type LogOptions, type Pod } from "./app-logs.js";
import { redact } from "./redact.js";
import { SpecError, type Spec } from "./spec.js";
import type { Endpoint } from "./monitor/check.js";
import type { Witness } from "./witness/spec.js";

/**
 * logs (docs/apps.md): one way to read what an app, a database or the deployer said, which picks where
 * from. Live from the pods (app-logs.ts) when the cluster answers and they hold the whole window asked
 * for; from the witness that keeps the cluster's logs (VictoriaLogs, witness/logs-client.ts) when the
 * cluster does not answer, no pod of it is running, a pod started within the window (what the pod
 * before it said is gone from the cluster), or the window is longer than LIVE_WINDOW. It says which it
 * used, why, and whether the other may have more.
 */

export type Source = "auto" | "live" | "witness";
export interface LogsRequest extends LogOptions { source?: Source }

/** Longer than this, the witness: pods are replaced by every deploy, and a pod's log is cut at 10 MiB. */
const LIVE_WINDOW_MS = 60 * 60_000;
const WITNESS_DEFAULT_SINCE = "24h";
const WITNESS_MAX_LINES = 1000;

/** The witness that keeps the cluster's logs, with where it answers and the password of its keys. */
export interface LogsWitness { w: Witness; find: () => Promise<Endpoint>; password: () => string }

export interface LogsDeps {
  /** kubectl against the cluster. */
  run: (args: string[]) => Promise<string>;
  /** The witness, when the spec sends its logs to one; read only if it is used. */
  witness?: () => Promise<LogsWitness>;
  query?: (w: Witness, password: string, query: string, opts: { since: string; limit: number; find: () => Promise<Endpoint> }) => Promise<string>;
  now?: () => number;
}

const UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export function windowOf(since: string | undefined): number | undefined {
  if (since === undefined) return undefined;
  const m = /^(\d{1,5})([smhd])$/.exec(since.trim());
  if (!m) throw new SpecError(`since must be a number and s, m, h or d, such as 15m, 2h or 7d, not '${since}'.`);
  return Number(m[1]) * UNITS[m[2] as keyof typeof UNITS];
}

/** As kubectl takes it (s, m, h) and as the witness takes it (m, h, d). */
const liveSince = (ms: number) => (ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms % 60_000 === 0 ? `${ms / 60_000}m` : `${Math.ceil(ms / 1000)}s`);
const witnessSince = (ms: number) => (ms % 86_400_000 === 0 ? `${ms / 86_400_000}d` : ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : `${Math.max(1, Math.ceil(ms / 60_000))}m`);

const quoted = (s: string) => JSON.stringify(s);
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ERROR_WORDS = "(?i)(error|exception|fatal|panic|traceback|level=error|\"level\":\"error\")";

/** The LogsQL query of the same lines on the witness: the cluster, the pods of the target, the filters. */
export function witnessQuery(spec: Spec, o: LogsRequest): string {
  const t = logTarget(spec, o.app);
  const who = t.kind === "app"
    ? `app:=${quoted(o.app)}`
    : t.kind === "deployer"
      ? `namespace:=${quoted(t.namespace)} pod:~${quoted("^stardust-deployer-")}`
      : `namespace:=${quoted(t.namespace)} pod:~${quoted(`^${o.app}-[0-9]+$`)}`;
  return [
    `cluster:=${quoted(spec.name)}`, who,
    ...(o.errors ? [`_msg:~${quoted(ERROR_WORDS)}`] : []),
    ...(o.grep ? [`_msg:~${quoted(`(?i)${escapeRegex(o.grep)}`)}`] : []),
  ].join(" ");
}

/** Why the pods do not hold the whole window, or undefined when they do. */
export function liveGap(pods: Pod[], windowMs: number | undefined, now: number): string | undefined {
  if (windowMs === undefined) return undefined;
  const starts = pods.map((p) => Date.parse(p.status?.startTime ?? "")).filter((t) => !Number.isNaN(t));
  const youngest = Math.max(...starts);
  if (!starts.length || youngest <= now - windowMs) return undefined;
  const name = pods[starts.indexOf(youngest)]!.metadata.name;
  return `pod ${name} started ${Math.round((now - youngest) / 60_000)} min ago, within the ${liveSince(windowMs)} asked for: what the pods before it said is no longer in the cluster`;
}

async function fromWitness(spec: Spec, o: LogsRequest, deps: LogsDeps, why: string): Promise<string> {
  if (!deps.witness) throw new SpecError(`No witness keeps the logs of '${spec.name}' (platform.telemetry with logs in its spec): there is nothing to read there (the witness was read because ${why}).`);
  const { w, find, password } = await deps.witness();
  const windowMs = windowOf(o.since);
  const since = windowMs === undefined ? WITNESS_DEFAULT_SINCE : witnessSince(windowMs);
  const limit = Math.min(o.lines ?? 200, WITNESS_MAX_LINES);
  const query = witnessQuery(spec, o);
  const { queryLogs } = await import("./witness/logs-client.js");
  const run = deps.query ?? queryLogs;
  const body = await run(w, password(), query, { since, limit, find });
  return [
    `Source: witness '${w.name}' (its VictoriaLogs), because ${why}. The last ${since}, at most ${limit} lines, oldest first; secrets hidden before they left the cluster. Query: ${query}`,
    "",
    body,
    "",
    o.previous ? "Note: previous only applies to live logs; the witness has every container's lines, before and after each restart." : "Live from the pods may have the last few seconds the witness has not received yet: source: live reads them, while the cluster answers.",
  ].join("\n");
}

const liveNote = (deps: LogsDeps): string =>
  deps.witness
    ? "Source: live from the pods. The witness keeps these logs for days too: source: witness (or a since longer than 1h) for what pods that are gone said."
    : "Source: live from the pods. No witness keeps this cluster's logs (platform.telemetry), so what a deleted pod said is not kept anywhere.";

/** The target's pods, or why there are none to read. */
async function podsOrWhy(spec: Spec, o: LogsRequest, deps: LogsDeps): Promise<{ pods?: Pod[]; why?: string }> {
  const t = logTarget(spec, o.app);
  try {
    const pods = await targetPods(deps.run, t);
    return pods.length ? { pods } : { why: `${t.what} has no pod running in the cluster` };
  } catch (err) {
    // SAFETY: kubectl only throws Error.
    const reason = redact((err as Error).message.split("\n").find((l) => l.trim()) ?? "no answer").slice(0, 200);
    return { why: `the cluster does not answer (${reason})` };
  }
}

/** Live, and why not when it cannot be (the reason the witness is read instead). */
async function tryLive(spec: Spec, o: LogsRequest, deps: LogsDeps): Promise<{ text?: string; why?: string }> {
  const { pods, why } = await podsOrWhy(spec, o, deps);
  if (!pods) return { why: why! };
  const gap = o.source === "live" ? undefined : liveGap(pods, windowOf(o.since), (deps.now ?? Date.now)());
  if (gap && deps.witness) return { why: gap };
  const since = windowOf(o.since);
  const text = await readLogs(deps.run, spec, { ...o, ...(since === undefined ? {} : { since: liveSince(since) }) }, pods);
  return { text: `${text}\n\n${liveNote(deps)}${gap ? ` Note: ${gap}.` : ""}` };
}

/** The answer of logs: the lines, from where they were read, and why. */
export async function readLogsAnywhere(spec: Spec, o: LogsRequest, deps: LogsDeps): Promise<string> {
  logTarget(spec, o.app);
  const windowMs = windowOf(o.since);
  if (o.lines !== undefined && (!Number.isInteger(o.lines) || o.lines < 1 || o.lines > 5000)) throw new SpecError("lines must be a whole number from 1 to 5000.");
  if (o.source === "witness") return fromWitness(spec, o, deps, "it was asked for");
  if (o.source !== "live" && !o.previous && windowMs !== undefined && windowMs > LIVE_WINDOW_MS && deps.witness) {
    return fromWitness(spec, o, deps, `the window (${o.since}) is longer than 1 hour`);
  }
  const live = await tryLive(spec, o, deps);
  if (live.text) return live.text;
  if (o.source === "live" || !deps.witness) {
    return `Could not read the logs live: ${live.why}.\n${deps.witness ? "source: witness reads what its witness kept." : "No witness keeps this cluster's logs (platform.telemetry); call status to see why the cluster or its pods are not there."}`;
  }
  return fromWitness(spec, o, deps, live.why!);
}
