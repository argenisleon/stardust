import { APPS } from "./apps.js";
import * as engine from "./engine.js";
import { errorLines, knownSecretValues, redact } from "./log-redact.js";
import { POSTGRES } from "./postgres.js";
import { secretOf as redisSecret } from "./redis.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * The recent logs of an app, a database or the deployer, read live from the pods of a running cluster:
 * merged in time order, labelled by pod, with secrets hidden (log-redact.ts). Only what the pods still
 * have: a deleted pod or a cluster that does not answer has none here.
 */

export interface LogOptions {
  /** An app of the spec, a MySQL, PostgreSQL or Redis of its platform, or "deployer". */
  app: string;
  /** Lines per container, from its end. */
  lines?: number;
  /** Only this recent: 30s, 15m, 2h. */
  since?: string;
  /** Only the lines that look like errors, and the stack traces under them. */
  errors?: boolean;
  /** Only the lines with this text (case does not matter), searched after the secrets are hidden. */
  grep?: string;
  /** The logs of the container before its last restart. */
  previous?: boolean;
}

type Run = (args: string[]) => Promise<string>;

interface Target { what: string; namespace: string; selector: string; secrets: string[]; kind: "app" | "database" | "deployer" }

const DEFAULT_LINES = 200;
const DEFAULT_LINES_SINCE = 1000;
const MAX_LINES = 5000;
/**
 * With errors or grep, how far back each container is read before filtering: the filter then keeps the last
 * `lines` that match. Filtering only the last `lines` missed them: a web logs its health check every few
 * seconds, so 200 lines were a few minutes (seen on 2026-12-09). With since, the whole window is read.
 */
const SCAN_LINES = 20_000;
/** About 12,000 tokens: enough to read, not enough to fill the agent's context. */
const MAX_CHARS = 48_000;
const DEPLOYER = new Set(["deployer", APPS.deployer]);

function platformTarget(spec: Spec, name: string): Target | undefined {
  const p = spec.platform;
  const ns = POSTGRES.namespace;
  if (p?.mysql.some((d) => d.name === name)) return { what: `MySQL '${name}'`, namespace: ns, selector: `stardust.dev/mysql=${name}`, secrets: [`${name}-app`], kind: "database" };
  if (p?.postgres.some((d) => d.name === name)) return { what: `PostgreSQL '${name}'`, namespace: ns, selector: `cnpg.io/cluster=${name}`, secrets: [`${name}-app`], kind: "database" };
  if (p?.redis.some((d) => d.name === name)) return { what: `Redis '${name}'`, namespace: ns, selector: `stardust.dev/redis=${name}`, secrets: [redisSecret(name)], kind: "database" };
  if (p?.convex.some((d) => d.name === name)) return { what: `Convex '${name}'`, namespace: ns, selector: `stardust.dev/convex=${name}`, secrets: [`${name}-convex`, `${name}-convex-backend`], kind: "database" };
  return undefined;
}

/** Where the pods of `name` are; an unknown name says the ones there are. */
export function logTarget(spec: Spec, name: string): Target {
  if ((spec.apps ?? []).some((a) => a.name === name)) return { what: `app '${name}'`, namespace: APPS.namespace, selector: `${APPS.label}=${name}`, secrets: [`${name}-env`], kind: "app" };
  const db = platformTarget(spec, name);
  if (db) return db;
  if (DEPLOYER.has(name)) return { what: "the stardust deployer", namespace: APPS.namespace, selector: `app.kubernetes.io/name=${APPS.deployer}`, secrets: [], kind: "deployer" };
  const p = spec.platform;
  const known = [...(spec.apps ?? []).map((a) => a.name), ...(p ? [...p.mysql, ...p.postgres, ...p.redis, ...p.convex].map((d) => d.name) : []), "deployer"];
  throw new SpecError(`'${name}' is not an app, database, Redis or Convex of '${spec.name}'. Logs can be read of: ${known.join(", ")}.`);
}

function checkOptions(o: LogOptions): void {
  if (o.since !== undefined && !/^\d{1,5}[smh]$/.test(o.since)) throw new SpecError(`since must be a number and s, m or h, such as 15m or 2h, not '${o.since}'.`);
  if (o.lines !== undefined && (!Number.isInteger(o.lines) || o.lines < 1 || o.lines > MAX_LINES)) throw new SpecError(`lines must be a whole number from 1 to ${MAX_LINES}.`);
}

interface Terminated { reason?: string; exitCode?: number; finishedAt?: string }
interface ContainerStatus { name: string; restartCount: number; state?: { waiting?: { reason?: string } }; lastState?: { terminated?: Terminated } }
export interface Pod { metadata: { name: string }; spec?: { containers?: { name: string }[] }; status?: { phase?: string; startTime?: string; containerStatuses?: ContainerStatus[] } }

/** The values of the target's secrets, to hide them by value too; none when they cannot be read. */
async function secretValues(run: Run, t: Target): Promise<string[]> {
  const values: string[] = [];
  for (const name of t.secrets) {
    try {
      // SAFETY: kubectl get secret -o json answers a Secret, whose data may be missing.
      const data = (JSON.parse(await run(["get", "secret", name, "-n", t.namespace, "-o", "json"])) as { data?: Record<string, string> }).data ?? {};
      values.push(...knownSecretValues(Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Buffer.from(v, "base64").toString("utf8")]))));
    } catch {
      // No such secret (an app without variables): the patterns still apply.
    }
  }
  return values;
}

function lastExitText(last: Terminated | undefined): string {
  if (!last) return "";
  const reason = last.reason ? ` (${last.reason})` : "";
  const when = last.finishedAt ? ` at ${last.finishedAt}` : "";
  return `, last exit ${last.exitCode ?? "?"}${reason}${when}`;
}

const restartText = (c: ContainerStatus, named: boolean): string =>
  `${named ? `${c.name} ` : ""}restarted ${c.restartCount} time(s)${lastExitText(c.lastState?.terminated)}${c.state?.waiting?.reason ? `, now ${c.state.waiting.reason}` : ""}`;

/** Restarts, the last exit and what the container waits for, for the agent to know previous logs exist. */
function restartLine(pod: Pod): string | undefined {
  const restarted = (pod.status?.containerStatuses ?? []).filter((c) => c.restartCount > 0);
  if (!restarted.length) return undefined;
  const named = (pod.spec?.containers?.length ?? 1) > 1;
  return `- ${pod.metadata.name}: ${restarted.map((c) => restartText(c, named)).join("; ")}`;
}

export interface LogLine { at: string; source: string; text: string }

/** Terminal colours some apps print (NestJS does), which only make the lines harder to read. Seen on 2026-12-09. */
const COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** `kubectl logs --timestamps` output as lines: the timestamp, then the text, without terminal colours. */
export function parseLogLines(raw: string, source: string): LogLine[] {
  return raw.split("\n").filter((l) => l.trim()).map((l) => {
    const space = l.indexOf(" ");
    const at = space > 0 && /^\d{4}-\d\d-\d\dT/.test(l) ? l.slice(0, space) : "";
    return { at, source, text: (at ? l.slice(space + 1) : l).replace(COLOURS, "") };
  });
}

const filters = (o: LogOptions): boolean => Boolean(o.errors || o.grep);

/** Lines per container returned: as asked, or the default for a window or for the end of the logs. */
const wantedLines = (o: LogOptions): number => o.lines ?? (o.since ? DEFAULT_LINES_SINCE : DEFAULT_LINES);

function logArgs(pod: string, container: string, t: Target, o: LogOptions): string[] {
  const tail = !filters(o) ? wantedLines(o) : o.since ? -1 : SCAN_LINES;
  return ["logs", pod, "-n", t.namespace, "-c", container, "--timestamps", `--tail=${tail}`, ...(o.since ? [`--since=${o.since}`] : []), ...(o.previous ? ["--previous"] : []), "--request-timeout=30s"];
}

/** Redacted, then filtered: what the filters see is what is returned, so they cannot probe a hidden value. */
function filtered(lines: LogLine[], known: string[], o: LogOptions): LogLine[] {
  const clean = lines.map((l) => ({ ...l, text: redact(l.text, known) }));
  const wanted = o.errors ? errorLines(clean) : clean;
  const needle = o.grep?.toLowerCase();
  const found = needle ? wanted.filter((l) => l.text.toLowerCase().includes(needle)) : wanted;
  return filters(o) ? found.slice(-wantedLines(o)) : found;
}

interface Read { lines: LogLine[]; notes: string[] }

/** One container's logs; a container without them (no previous one, still starting) is a note, not a failure. */
async function readContainer(run: Run, pod: Pod, container: string, ctx: { t: Target; o: LogOptions; known: string[] }): Promise<Read> {
  const many = (pod.spec?.containers?.length ?? 1) > 1;
  const source = many ? `${pod.metadata.name}/${container}` : pod.metadata.name;
  try {
    const raw = await run(logArgs(pod.metadata.name, container, ctx.t, ctx.o));
    return { lines: filtered(parseLogLines(raw, source), ctx.known, ctx.o), notes: [] };
  } catch (err) {
    // SAFETY: kubectl only throws Error.
    const said = (err as Error).message;
    const why = /previous terminated container .* not found|not found in pod/i.test(said) && ctx.o.previous ? "it has not restarted, so there is no previous container" : redact(said.split("\n").find((l) => l.trim()) ?? "no answer").slice(0, 300);
    return { lines: [], notes: [`- ${source}: ${why}`] };
  }
}

/** The newest lines that fit, and how many older ones were left out. */
export function fitLines(lines: string[], max = MAX_CHARS): { kept: string[]; cut: number } {
  let size = 0;
  let i = lines.length;
  while (i > 0 && size + lines[i - 1]!.length + 1 <= max) size += lines[--i]!.length + 1;
  return { kept: lines.slice(i), cut: i };
}

const lineOf = (l: LogLine) => `${l.at ? `${l.at.slice(0, 23).replace("T", " ")} ` : ""}${l.source}  ${l.text}`;

function header(cluster: string, t: Target, pods: Pod[], o: LogOptions): string {
  const how = [o.since ? `the last ${o.since}` : "", o.lines || !o.since ? `the last ${wantedLines(o)}${filters(o) ? " matching" : ""} lines per container${filters(o) && !o.since ? ` (of its last ${SCAN_LINES.toLocaleString("en")})` : ""}` : "", o.previous ? "before its last restart" : ""].filter(Boolean).join(", ");
  const only = [o.errors ? "only lines that look like errors (heuristic)" : "", o.grep ? `only lines with '${o.grep}'` : ""].filter(Boolean).join(", ");
  return `Logs of ${t.what} in cluster '${cluster}' (namespace ${t.namespace}, ${pods.length} pod(s): ${pods.map((p) => p.metadata.name).join(", ")}), ${how}${only ? `, ${only}` : ""}; times in UTC, secrets hidden as …:`;
}

/** The text app_logs returns, from what was read. */
function describeLogs(cluster: string, t: Target, pods: Pod[], o: LogOptions, read: Read): string {
  const restarts = pods.map(restartLine).filter((l): l is string => Boolean(l));
  // Stable: the lines of one container keep their order when their times are equal.
  const merged = [...read.lines].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map(lineOf);
  const { kept, cut } = fitLines(merged);
  return [
    header(cluster, t, pods, o),
    ...(restarts.length ? ["", "Restarts:", ...restarts, ...(o.previous ? [] : ["Call again with previous: true for the logs of each container before its last restart."])] : []),
    ...(read.notes.length ? ["", "Without logs:", ...read.notes] : []),
    "",
    ...(cut ? [`(cut: ${cut} older line(s) left out to keep the answer short; narrow it with since, errors or grep)`] : []),
    ...(kept.length ? kept : ["(no lines)"]),
  ].join("\n");
}

/** The pods of the target now. */
export async function targetPods(run: Run, t: Target): Promise<Pod[]> {
  // SAFETY: kubectl get pods -o json answers a PodList.
  return (JSON.parse(await run(["get", "pods", "-n", t.namespace, "-l", t.selector, "--request-timeout=20s", "-o", "json"])) as { items: Pod[] }).items;
}

/** Reads the logs of every container of every pod of the target; `given`, its pods when already read. */
export async function readLogs(run: Run, spec: Spec, o: LogOptions, given?: Pod[]): Promise<string> {
  checkOptions(o);
  const t = logTarget(spec, o.app);
  const pods = given ?? (await targetPods(run, t));
  if (!pods.length) return `${t.what} has no pods in cluster '${spec.name}' (namespace ${t.namespace}): it is not deployed, is scaled to zero, or its pods were deleted. Call status to see why.`;
  const known = await secretValues(run, t);
  const reads = await Promise.all(pods.flatMap((p) => (p.spec?.containers ?? []).map((c) => readContainer(run, p, c.name, { t, o, known }))));
  return describeLogs(spec.name, t, pods, o, { lines: reads.flatMap((r) => r.lines), notes: reads.flatMap((r) => r.notes) });
}

/** app_logs for a cluster deployed from this folder, or from `dir`; an API that does not answer is said. */
export async function appLogs(spec: Spec, o: LogOptions, dir = engine.workdir(spec)): Promise<string> {
  try {
    return await readLogs((args) => engine.kubectl(dir, args), spec, o);
  } catch (err) {
    if (err instanceof SpecError) throw err;
    // SAFETY: kubectl and engine only throw Error.
    const reason = (err as Error).message.split("\n").find((l) => l.trim()) ?? "no answer";
    return `Could not read the logs from cluster '${spec.name}': ${redact(reason).slice(0, 300)}\nIf the Kubernetes API does not answer, call status: the logs of a cluster that is down cannot be read live.`;
  }
}
