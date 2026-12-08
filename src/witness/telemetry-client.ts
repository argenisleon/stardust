import { randomBytes } from "node:crypto";
import type { Endpoint } from "../monitor/check.js";
import { SpecError } from "../spec.js";
import { witnessDir, witnessEndpoint } from "./index.js";
import { DISK_ALERT } from "./server.js";
import { telemetryKeys, type Witness } from "./spec.js";

/**
 * Reading the telemetry of a witness from this computer: PromQL queries for
 * the agent, and Grafana in the browser through a page on this computer that
 * adds the key, so the user never sees it and the browser never warns about
 * the witness's own certificate.
 */

type Find = () => Promise<Endpoint>;

function needsTelemetry(w: Witness): void {
  if (!w.telemetry) throw new SpecError(`Witness '${w.name}' keeps no telemetry: add telemetry: {} to its spec, then plan and apply it.`);
}

interface Sample {
  metric: Record<string, string>;
  value?: [number, string];
  values?: [number, string][];
}

/** One line per series: its labels, then its value. */
export function formatSamples(result: Sample[]): string {
  if (!result.length) return "No data: nothing matches the query (or no cluster sends metrics yet).";
  return result.slice(0, 200).map((s) => {
    const { __name__: name, ...labels } = s.metric;
    const tags = Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(", ");
    const value = s.value ? s.value[1] : s.values?.at(-1)?.[1] ?? "";
    return `${name ?? ""}{${tags}} ${value}`;
  }).join("\n") + (result.length > 200 ? `\n... and ${result.length - 200} more series` : "");
}

/** An instant PromQL query on the witness's VictoriaMetrics. */
export async function queryTelemetry(w: Witness, password: string, query: string, opts: { find?: Find; request?: typeof fetch } = {}): Promise<string> {
  needsTelemetry(w);
  const { find = () => witnessEndpoint(w, witnessDir(w)), request = fetch } = opts;
  const endpoint = await find();
  const disk = telemetryDisk(endpoint, telemetryKeys(password).view, request);
  let res: Response;
  try {
    res = await request(`${endpoint.url}/api/v1/query?query=${encodeURIComponent(query)}`, {
      headers: { authorization: `Bearer ${telemetryKeys(password).view}` }, tls: { ca: endpoint.ca }, signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new SpecError(`Witness '${w.name}' does not answer at ${endpoint.url} (${(err as Error).message}). Is its machine on?`);
  }
  if (res.status === 403) throw new SpecError(`Witness '${w.name}' has keys made from another STARDUST_BACKUP_PASSWORD.`);
  const body = (await res.json().catch(() => ({}))) as { status?: string; error?: string; data?: { result?: Sample[] } };
  if (!res.ok || body.status !== "success") throw new SpecError(`The query failed (HTTP ${res.status}): ${body.error ?? "no reason given"}.`);
  const warning = diskWarning(await disk);
  return `${warning}${formatSamples(body.data?.result ?? [])}`;
}

/** What the witness says of the volume of the metrics; nothing when it does not say (one from before 2026-12-08). */
async function telemetryDisk(endpoint: Endpoint, view: string, request: typeof fetch): Promise<{ usedPercent: number; freeBytes: number } | undefined> {
  try {
    const res = await request(`${endpoint.url}/telemetry/disk`, { headers: { authorization: `Bearer ${view}` }, tls: { ca: endpoint.ca }, signal: AbortSignal.timeout(10_000) });
    // SAFETY: the witness's /telemetry/disk answers this object (server.ts).
    return res.ok ? ((await res.json()) as { usedPercent: number; freeBytes: number }) : undefined;
  } catch {
    return undefined;
  }
}

/** A line before the answer when the volume is nearly full: the metrics since then may be missing. */
export function diskWarning(d: { usedPercent: number; freeBytes: number } | undefined): string {
  if (typeof d?.usedPercent !== "number" || d.usedPercent < DISK_ALERT) return "";
  return `Warning: the witness's volume of metrics is ${d.usedPercent}% full (${Math.round(d.freeBytes / 1048576)} MiB free). When it fills, VictoriaMetrics stores nothing new and recent data is missing; the clusters keep up to 520 MiB each and send it once there is room. Give the witness a bigger disk (or less retention) and apply it.
`;
}

/** Passes a request of the browser on to the witness's Grafana, with the key that reads instead of its cookies. */
function grafanaProxy(endpoint: Endpoint, view: string, request: typeof fetch) {
  return async (req: Request, url: URL): Promise<Response> => {
    const headers = new Headers(req.headers);
    for (const h of ["host", "cookie", "origin", "referer"]) headers.delete(h);
    headers.set("authorization", `Bearer ${view}`);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
    try {
      const res = await request(`${endpoint.url}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: "manual", tls: { ca: endpoint.ca }, decompress: false });
      const out = new Headers(res.headers);
      // Grafana's absolute redirects name its own host; here they stay on this page.
      const location = out.get("location");
      if (location) out.set("location", location.replace(/^https?:\/\/[^/]+/, ""));
      return new Response(res.body, { status: res.status, headers: out });
    } catch (err) {
      return new Response(`The witness does not answer: ${(err as Error).message}`, { status: 502 });
    }
  };
}

export interface TelemetryPage {
  url: string;
  close: () => void;
}

/**
 * Grafana of the witness at http://127.0.0.1:<port>: the first visit, with
 * the token of the address, leaves a cookie; every request then goes to the
 * witness with the key that reads. It stops after `timeoutMs`.
 */
export async function openTelemetry(w: Witness, password: string, opts: { find?: Find; request?: typeof fetch; timeoutMs?: number } = {}): Promise<TelemetryPage> {
  needsTelemetry(w);
  const { find = () => witnessEndpoint(w, witnessDir(w)), request = fetch, timeoutMs = 2 * 60 * 60_000 } = opts;
  const endpoint = await find();
  const view = telemetryKeys(password).view;
  const token = randomBytes(16).toString("hex");
  const cookie = `stardust-telemetry=${token}`;
  const proxy = grafanaProxy(endpoint, view, request);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === `/open/${token}`) {
        return new Response(null, { status: 302, headers: { location: "/grafana/d/stardust/stardust", "set-cookie": `${cookie}; HttpOnly; SameSite=Strict; Path=/` } });
      }
      if (!(req.headers.get("cookie") ?? "").split(/;\s*/).includes(cookie)) return new Response("Open the address stardust gave you.", { status: 403 });
      if (!url.pathname.startsWith("/grafana")) return new Response("not found", { status: 404 });
      return proxy(req, url);
    },
  });
  const timer = setTimeout(() => server.stop(true), timeoutMs);
  return { url: `http://127.0.0.1:${server.port}/open/${token}`, close: () => { clearTimeout(timer); server.stop(true); } };
}
