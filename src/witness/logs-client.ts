import type { Endpoint } from "../monitor/check.js";
import { redact } from "../redact.js";
import { SpecError } from "../spec.js";
import { witnessDir, witnessEndpoint } from "./index.js";
import { telemetryKeys, type Witness } from "./spec.js";

/**
 * Reading the logs a witness keeps (docs/telemetry.md), with LogsQL, from
 * this computer: they outlive the pods that wrote them and the clusters too.
 */

const MAX_LINES = 1000;
const MAX_MESSAGE = 2000;

interface LogLine {
  _time?: string;
  _msg?: string;
  cluster?: string;
  namespace?: string;
  pod?: string;
  container?: string;
}

/** How far back, as 30m, 6h or 7d: the start of the query. */
export function sinceToStart(since: string, now = Date.now()): string {
  const m = /^(\d+)([mhd])$/.exec(since.trim());
  if (!m) throw new SpecError(`since is a number of minutes, hours or days, such as 30m, 6h or 7d; not '${since}'.`);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
  return new Date(now - Number(m[1]) * unit).toISOString();
}

/** One line per log, oldest first: time, cluster, namespace/pod [container], and the message, redacted and cut. */
export function formatLogs(body: string, limit: number): string {
  // SAFETY: VictoriaLogs answers one JSON object per line.
  const lines = body.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as LogLine);
  if (!lines.length) return "No logs: nothing matches the query in that time (or no cluster sends logs yet).";
  lines.sort((a, b) => (a._time ?? "").localeCompare(b._time ?? ""));
  const out = lines.map((l) => {
    // A row of a pipe such as stats has no message: its fields, as they are.
    if (l._msg === undefined) return redact(JSON.stringify(l));
    const msg = redact(l._msg ?? "");
    const cut = msg.length > MAX_MESSAGE ? `${msg.slice(0, MAX_MESSAGE)} ... (${msg.length - MAX_MESSAGE} more characters)` : msg;
    return `${l._time ?? "?"} ${l.cluster ?? "?"} ${l.namespace ?? "?"}/${l.pod ?? "?"} [${l.container ?? "?"}] ${cut}`;
  });
  const more = lines.length >= limit ? `\n(the last ${limit} lines; narrow the query or raise limit for more)` : "";
  return out.join("\n") + more;
}

/** A LogsQL query on the witness's VictoriaLogs: the newest `limit` lines since then, shown oldest first. */
export async function queryLogs(
  w: Witness, password: string, query: string,
  opts: { since?: string; limit?: number; find?: () => Promise<Endpoint>; request?: typeof fetch } = {},
): Promise<string> {
  if (!w.telemetry) throw new SpecError(`Witness '${w.name}' keeps no telemetry: add telemetry: {} to its spec, then plan and apply it.`);
  if (!w.telemetry.logs) throw new SpecError(`Witness '${w.name}' keeps no logs (telemetry.logs: false in its spec).`);
  const { since = "24h", find = () => witnessEndpoint(w, witnessDir(w)), request = fetch } = opts;
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 100)), MAX_LINES);
  const params = new URLSearchParams({ query, limit: String(limit), start: sinceToStart(since) });
  const endpoint = await find();
  let res: Response;
  try {
    res = await request(`${endpoint.url}/select/logsql/query?${params}`, {
      headers: { authorization: `Bearer ${telemetryKeys(password).view}` }, tls: { ca: endpoint.ca }, signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new SpecError(`Witness '${w.name}' does not answer at ${endpoint.url} (${(err as Error).message}). Is its machine on?`);
  }
  // A witness applied before it kept logs knows no such path, and refuses it as it refuses a wrong key.
  if (res.status === 403) throw new SpecError(`Witness '${w.name}' refused the key: either it was applied before it kept logs (witness_plan and witness_apply again: its machine is replaced, the metrics stay), or its keys come from another STARDUST_BACKUP_PASSWORD.`);
  const body = await res.text();
  if (!res.ok) throw new SpecError(`The query failed (HTTP ${res.status}): ${body.slice(0, 500) || "no reason given"}.`);
  return formatLogs(body, limit);
}
