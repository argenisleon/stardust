import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { CATALOG } from "./catalog.js";
import { estimate, formatEstimate } from "./cost.js";
import { toMermaid } from "./diagram.js";
import * as engine from "./engine.js";
import { startCredentialsPage, type CredentialsPage } from "./credentials-page.js";
import { infisicalEnvironmentOf, loadCredentials, newCredentialsKeeper, plannedSpec, requirementsOf, savedNames, type Holder } from "./credentials.js";
import { lint } from "./lint.js";
import { takeInfisicalCredentials } from "./infisical.js";
import { formatRequirements } from "./requirements.js";
import { executeRollout, formatRollout, prepareRollout } from "./rollout.js";
import { scale } from "./scale.js";
import { parseSpec, SIZES, stringifySpec, type Spec } from "./spec.js";

/**
 * The tools of the MCP server, defined once and served two ways: by mcp.ts on the user's computer (all
 * of them, over stdio), and by the gateway (gateway.ts) to people with a token, only the ones their role
 * allows (access.ts).
 */

type Callback = (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;
interface Definition { name: string; config: { inputSchema?: unknown }; callback: Callback }
const definitions: Definition[] = [];

/**
 * Collects the tools as they are defined below; buildServer registers them on a real server.
 * A tool that throws answers with the message of the error, so none needs a try of its own.
 */
const server = {
  registerTool: ((name: string, config: Definition["config"], callback: Callback) => {
    const guarded: Callback = async (...args) => {
      try {
        return await callback(...args);
      } catch (err) {
        return fail(err);
      }
    };
    definitions.push({ name, config, callback: guarded });
  }) as unknown as McpServer["registerTool"],
};

/** The server the tools of this process answer through, for the pages offered with elicitation. */
let live: McpServer | undefined;

/** The names of every tool, local or not. */
export const toolNames = (): string[] => definitions.map((d) => d.name);

/** Runs around a call of a tool, with its arguments; `call` runs the tool with the arguments given. */
export type Around = (tool: string, args: Record<string, unknown>, call: (args: Record<string, unknown>) => Promise<CallToolResult>) => Promise<CallToolResult>;

export interface ServerOptions {
  /** Which tools to offer; every one when absent. */
  only?: (tool: string) => boolean;
  around?: Around;
  instructions?: string;
}

export function buildServer(opts: ServerOptions = {}): McpServer {
  const s = new McpServer({ name: "stardust", version: "0.1.0" }, opts.instructions ? { instructions: opts.instructions } : {});
  live = s;
  for (const d of definitions.filter((d) => !opts.only || opts.only(d.name))) {
    const around = opts.around;
    // A tool without arguments gets only the request's extra, not the arguments first.
    const withArgs = d.config.inputSchema !== undefined;
    const callback: Callback = !around
      ? d.callback
      : withArgs
        ? (args, extra) => around(d.name, args as Record<string, unknown>, async (a) => d.callback(a, extra))
        : (extra) => around(d.name, {}, async () => d.callback(extra));
    (s.registerTool as unknown as (n: string, c: unknown, cb: Callback) => void)(d.name, d.config, callback);
  }
  return s;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (err: unknown) => ({ ...text((err as Error).message), isError: true });
const specArg = z.string().describe("The cluster spec as YAML text");
const holderArg = z.string().describe("The spec as YAML text: a cluster's, a witness's (it starts with witness:) or a cache's (it starts with cache:)");
const specFileArg = z.string().describe("Path of the spec file on the user's computer, such as stardust.yaml: the secrets files are found from its folder");
/** By name instead of by path (inventory/targets.ts): what inventory lists. */
const byName = {
  specFile: specFileArg.optional(),
  cluster: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/).optional().describe("Instead of specFile: the name of a cluster deployed from this computer, as inventory lists it"),
};
const witnessByName = {
  specFile: z.string().optional().describe("Path of the witness spec file (it starts with witness:)"),
  witness: z.string().optional().describe("Instead of specFile: the name of a witness deployed from this computer, as inventory lists it"),
  cluster: z.string().optional().describe("Instead of specFile: a cluster deployed from this computer; its telemetry witness is used"),
};
const targets = () => import("./inventory/targets.js");

/** A cluster spec, or a witness spec (witness/), which keeps credentials of its own. */
async function holderOf(text: string): Promise<Holder> {
  const holder = (await import("./credentials.js")).parseHolder(text);
  // What is set is told from what Infisical keeps for this holder, not for the one of the call before.
  await takeInfisicalCredentials(infisicalEnvironmentOf(holder));
  return holder;
}
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

function findings(spec: Spec): { report: string; hasErrors: boolean } {
  const all = lint(spec);
  return {
    report: all.length ? all.map((f) => `${f.level}: ${f.message}`).join("\n") : "No findings.",
    hasErrors: all.some((f) => f.level === "error"),
  };
}
const mermaidBlock = (code: string) => "```mermaid\n" + code + "\n```";

server.registerTool(
  "catalog",
  {
    title: "Provider catalog",
    description: "Lists the providers stardust supports, the neutral sizes (small, medium, large) mapped to each provider's instance type, regions, and list prices. Call this before writing a spec.",
    inputSchema: {},
    annotations: readOnly,
  },
  async () => text(JSON.stringify(CATALOG, null, 2)),
);

server.registerTool(
  "validate",
  {
    title: "Validate spec",
    description: "Checks a cluster spec against the schema and reports errors and risks (single control plane, open admin access, regions without load balancers).",
    inputSchema: { spec: specArg },
    annotations: readOnly,
  },
  async ({ spec }) => {
    return text(findings(parseSpec(spec)).report);
  },
);

server.registerTool(
  "diagram",
  {
    title: "Diagram",
    description: "Renders the cluster described by a spec as a Mermaid flowchart: provider, region, control plane, pools and load balancers. Show the result to the user as a mermaid code block.",
    inputSchema: { spec: specArg },
    annotations: readOnly,
  },
  async ({ spec }) => {
    return text(mermaidBlock(toMermaid(parseSpec(spec))));
  },
);

server.registerTool(
  "infra_map",
  {
    title: "Infrastructure map",
    description: "Returns the map of a whole deployment: every cluster the specs given lead to (following pair.with, standby.of, the witnesses of telemetry, monitor and traffic, and the cache), and how they connect: visitors, traffic (Cloudflare or the DNS of witnesses) and load balancers; database replication of a pair or standby; metrics and logs to the witness; monitor reports; the Talos image from the cache. With detail full (the default) also the apps (replicas, domains, image tag, stopped on a standby), the databases, Redis and volumes, which app uses which, app-to-app calls read from plain env (http://<other app>) and databases outside stardust read from plain env (DB_HOST, mysql://...). It never reads secrets files nor Infisical: when the apps use something outside stardust that only secrets name (such as AWS RDS), ask the user and pass it in external. Returns a mermaid block to show the user as is, and the same graph as JSON (nodes with kind and attributes, edges with kind and label) for other tools. Call it with detail overview after designing more than one cluster or a pair, when the user asks how the infrastructure fits together, and with live: true before a failover: it reads, only reading, the clusters deployed from this folder (nodes Ready, ready replicas of each app, which cluster of a pair is the main one). Without live it makes no call to any cloud. For one cluster's machines, as a plan or rollout shows them, use diagram instead.",
    inputSchema: {
      specFiles: z.array(z.string()).min(1).describe("Paths of spec files on the user's computer: one is enough, the specs it points to are read too. Give several for clusters not linked to each other"),
      detail: z.enum(["overview", "full"]).optional().describe("overview: clusters, witnesses, caches and the edges between them; full (default): apps and platform too"),
      live: z.boolean().optional().describe("Also read the clusters deployed from this folder, only reading: nodes Ready, ready replicas, the role in a pair"),
      external: z.array(z.strictObject({
        name: z.string().min(1).max(60).describe("Such as AWS RDS"),
        note: z.string().max(60).optional().describe("A second line, such as MySQL · us-east-1"),
        apps: z.array(z.string()).optional().describe("The apps that use it; every cluster when not given"),
      })).optional().describe("What the apps use that stardust does not run and the specs do not show"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFiles, detail, live, external }) => {
    const { formatMap, infraMap } = await import("./infra-map/index.js");
    const map = await infraMap(specFiles, { detail: detail ?? "full", live, external });
    return { content: [{ type: "text" as const, text: formatMap(map) }, { type: "text" as const, text: `The same map as a graph (JSON):\n${JSON.stringify(map)}` }] };
  },
);

server.registerTool(
  "estimate",
  {
    title: "Estimate cost",
    description: "Estimates the monthly cost of a spec from list prices, per item and per currency. Notes say what it leaves out, such as the witness that keeps the metrics of platform.telemetry: show them with the table.",
    inputSchema: { spec: specArg },
    annotations: readOnly,
  },
  async ({ spec }) => {
    return text(formatEstimate(estimate(parseSpec(spec))));
  },
);

server.registerTool(
  "scale",
  {
    title: "Scale (preview)",
    description: "Scales a node group horizontally (count) and/or vertically (size) and returns the new spec, the cost before and after, warnings, and a diagram with the affected nodes highlighted. Changes nothing in the cloud: save the returned spec and run plan to see the real changes.",
    inputSchema: {
      spec: specArg,
      target: z.string().describe("Pool name, or 'controlPlane'"),
      count: z.number().int().min(0).optional().describe("New number of nodes (horizontal scaling)"),
      size: z.enum(SIZES).optional().describe("New node size (vertical scaling)"),
    },
    annotations: readOnly,
  },
  async ({ spec, target, count, size }) => {
    const r = scale(parseSpec(spec), { target, count, size });
    return text(
      [
        "## Changes", ...(r.changes.length ? r.changes.map((c) => `- ${c}`) : ["- none"]),
        "## Warnings", ...(r.warnings.length ? r.warnings.map((w) => `- ${w}`) : ["- none"]),
        "## Cost before", formatEstimate(r.before),
        "## Cost after", formatEstimate(r.after),
        "## Diagram after", mermaidBlock(toMermaid(r.spec, r.affected)),
        "## New spec", "```yaml\n" + stringifySpec(r.spec) + "```",
      ].join("\n\n"),
    );
  },
);

server.registerTool(
  "requirements",
  {
    title: "Credentials needed",
    description: "Lists the tokens and keys a spec needs to be deployed: what each is for, the only permissions to give it, where to create it, whether it is kept inside the cluster, and whether it is already set (never its value). Call it before plan, and show it to the user so they create each token with only those permissions. Never ask the user to paste a token in the chat.",
    inputSchema: { spec: holderArg },
    annotations: readOnly,
  },
  async ({ spec }) => {
    const parsed = await holderOf(spec);
    return text(formatRequirements(requirementsOf(parsed), process.env, await savedNames(parsed)));
  },
);

// A client run without a person (claude -p, for one) refuses to open a page on its own, with nothing shown.
/** How long a client may take to answer the request to open a page; a person reading it needs a while. */
const ELICIT_WAIT_MS = 3 * 60_000;

const NOT_OPENED = "The page was not opened; nothing was saved. If the user says they saw no request to open it (a client without a person in front, such as claude -p, refuses on its own), call this tool again with showLink: true and show them the link.";

/** For the tools that open a page: the link to show instead, when the client did not open it. */
const showLinkArg = z.boolean().optional().describe("Return the link for the user to open instead of asking the client to open it. Only after the page was not opened and the user saw no request to open it.");

const AFTER_PAGE = "It works only on this computer, once, for 10 minutes. Never ask for the tokens in the chat. When the user says they saved, call check: it says what is still missing and tries each one.";

/**
 * Asks the client to open a local page: the link goes to the user, not to the
 * model. Without that ability, the link is returned for the agent to show.
 */
async function offerPage(page: CredentialsPage, what: string, after: string, o: { why?: string; declined?: () => Promise<string>; showLink?: boolean } = {}): Promise<string> {
  if (o.showLink || !live?.server.getClientCapabilities()?.elicitation?.url) return `Show the user this link to ${what} in their browser: ${page.url}\n${after}`;
  const elicitationId = randomUUID();
  const notify = live.server.createElicitationCompletionNotifier(elicitationId);
  void page.done.then((names) => (names.length ? notify() : undefined)).catch(() => undefined);
  // A client that never answers (seen with claude -p fed a stream, 2026-12-08) must not leave the agent without
  // the page: past the wait, the link is given to show, and the page stays open for it.
  const answer = await live.server.elicitInput({
    mode: "url",
    message: `Open a page on this computer to ${what}. ${o.why ?? "They are saved encrypted and never pass through the chat."}`,
    url: page.url,
    elicitationId,
  }, { timeout: ELICIT_WAIT_MS }).catch((err: Error) => (/timed out/i.test(err.message) ? undefined : Promise.reject(err)));
  if (!answer) return `The client did not answer the request to open the page. Show the user this link to ${what} in their browser: ${page.url}\n${after}`;
  if (answer.action === "accept") return `The page is open in the user's browser. ${after}`;
  page.close();
  return o.declined ? o.declined() : NOT_OPENED;
}

const offerCredentialsPage = async (spec: Holder, showLink?: boolean) => offerPage(await startCredentialsPage(spec), `enter the credentials of '${spec.name}'`, AFTER_PAGE, { showLink });

server.registerTool(
  "credentials",
  {
    title: "Enter credentials",
    description: "Opens a page on the user's computer where they paste the tokens and keys the spec needs (the ones requirements lists); they are saved encrypted on that computer and never pass through the chat. Use it instead of ever asking for a token in the conversation. Returns before the user finishes: when they say they saved, call requirements to confirm.",
    inputSchema: { spec: holderArg, showLink: showLinkArg },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ spec, showLink }) => {
    return text(await offerCredentialsPage(await holderOf(spec), showLink));
  },
);

server.registerTool(
  "check",
  {
    title: "Check before deploying",
    description: "Tries, only reading, everything a deployment of the spec needs: each token and key against its provider (valid, which permissions it lacks and, where the provider shows it, which it has beyond what the cluster needs), that every image of the apps exists and can be pulled, that every secrets file of the apps exists and opens with STARDUST_SECRETS_PASSWORD (line `secrets files`), that every Infisical project, environment and folder of the apps can be read with the infisical session or token apply will use (line `infisical`; an empty one is a warning), what the provider wants prepared once (a key named in providers.digitalocean.sshKeys, the Talos image on Hetzner and Google Cloud), that the provider offers every machine size of the spec in its region right now (also for a witness spec), and that OpenTofu and kubectl are installed. It counts variables and never shows a value. Creates nothing and costs nothing. Call it after credentials and before plan, and again after the user fixes something; show every failed or missing line. Pass specFile when the spec is in a file: the secrets files are found from its folder (with the text, from the server's folder). plan tries the same itself and refuses while one would make apply fail.",
    inputSchema: { spec: holderArg.optional(), specFile: specFileArg.optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async ({ spec, specFile }) => {
    const full = specFile === undefined ? undefined : path.resolve(specFile);
    const parsed = await holderOf(full ? await readFile(full, "utf8") : (spec ?? ""));
    await loadCredentials(parsed);
    const { formatChecks } = await import("./check.js");
    const { checkEverything } = await import("./preflight.js");
    return text(formatChecks(await checkEverything(parsed, process.env, fetch, undefined, full ? path.dirname(full) : process.cwd())));
  },
);

/** Where plan records the folder of the spec, for apply to read the paths of the spec from it. */
const PLAN_FOLDER = "plan-folder.json";

/** The spec given as a file, or as text whose paths are read from the server's folder. */
async function specOrFile(spec: string | undefined, specFile: string | undefined): Promise<{ parsed: Spec; baseDir: string }> {
  if (specFile === undefined) return { parsed: parseSpec(spec ?? ""), baseDir: process.cwd() };
  const { spec: parsed, baseDir } = await specAt(specFile);
  return { parsed, baseDir };
}

/** The folder of the spec plan was given, and its file when it was given as one. */
async function planFolder(dir: string): Promise<{ baseDir?: string; specFile?: string }> {
  const raw = await readFile(path.join(dir, PLAN_FOLDER), "utf8").catch(() => undefined);
  // SAFETY: written by planTool.
  return raw ? (JSON.parse(raw) as { baseDir?: string; specFile?: string }) : {};
}

server.registerTool(
  "plan",
  {
    title: "Plan",
    description: "For the first deployment of a cluster. Compiles the spec to OpenTofu and saves a plan of the real changes against the current state. To change a cluster that is already running, use rollout_plan instead, which keeps it online. Returns a plan id, the resources to create, update, replace and delete, and the numbered steps apply does inside the cluster after the machines (volumes, databases, standby, apps, traffic), in the order they run: show the user both. It also tries first what check tries, and stops without planning when a credential is missing, refused or lacks a permission, an image is not there, or a secrets file of an app is missing or does not open, or an Infisical project of an app cannot be read (each would make apply fail, some after machines exist): show that to the user and have them fix it (a token with credentials, a secrets file with app_secrets_edit, Infisical with infisical login or access to the project); skipCheck plans anyway, only when the user knows the check is wrong. And it ends with the monthly cost of the cluster: show it with the plan, since it is part of what the user approves. Reads provider APIs but changes nothing. Needs the tokens listed by requirements, in the server environment or kept for the cluster. Pass specFile when the spec is saved in a file (it must be, when apps have secrets files or the cluster stands by for another): apply reads those from its folder.",
    inputSchema: {
      spec: specArg.optional(),
      specFile: specFileArg.optional(),
      skipCheck: z.boolean().optional().describe("Plan without trying the credentials first. Only when the user says the check is wrong about a token"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async ({ spec, specFile, skipCheck }) => planTool(spec, specFile, skipCheck, false),
);

/** plan, and activate_plan of a cold standby: the same plan, which a cold standby only gets when asked to activate. */
async function planTool(spec: string | undefined, specFile: string | undefined, skipCheck: boolean | undefined, activate: boolean) {
  const { parsed, baseDir } = await specOrFile(spec, specFile);
  const f = findings(parsed);
  if (f.hasErrors) return fail(new Error(f.report));
  await loadCredentials(parsed);
  const dir = engine.workdir(parsed);
  // On a computer that did not create the cluster, its access from Infisical (docs/ci.md).
  await (await import("./ci-commands.js")).beforeDeploy("plan", parsed, {});
  // What would make apply fail stops it, before anything is planned.
  const { summary, steps, checks } = await (await import("./plan-checks.js")).planCluster(parsed, baseDir, skipCheck, activate);
  await writeFile(path.join(dir, PLAN_FOLDER), JSON.stringify({ baseDir }) + "\n");
  // The warnings of the spec go with the plan: they are part of what the user approves.
  const warnings = f.report === "No findings." ? [] : [f.report];
  return text([JSON.stringify(summary, null, 2), ...steps, ...warnings, ...checks].join("\n"));
}

/** apply, and activate: the machines of a saved plan, then its steps inside the cluster. */
async function applyTool(cluster: string, planId: string, more: { allowOffline?: boolean; replaceDatabases?: boolean }) {
  const { registryAuthFor } = await import("./apps.js");
  const { applyWithApps } = await import("./cluster-steps.js");
  const dir = engine.workdir({ name: cluster } as Spec);
  const planned = await plannedSpec(dir);
  if (planned) await loadCredentials(planned);
  const { baseDir, specFile } = await planFolder(dir);
  const result = await applyWithApps(dir, planId, { auth: registryAuthFor(planned), ...(baseDir ? { baseDir } : {}), ...(specFile ? { specFile } : {}), ...more });
  if (planned) await (await import("./ci-commands.js")).afterApply(planned);
  return text(result.text);
}

server.registerTool(
  "apply",
  {
    title: "Apply",
    description: "Applies a saved plan: creates, resizes or deletes real machines and costs money, then does the steps plan listed inside the cluster (platform, standby, apps, traffic), several at once when they do not need each other. Its answer ends with the time each step took and the total; when a step fails it names it and the steps not done because of it (the others still run), and the machines stay changed. Only call this after the user has seen the plan and explicitly approved that plan id. It refuses, changing nothing, a plan that expired (a day after it was made, or an hour when it creates the Talos image in Vultr; its `expires` says when: plan again and show the new plan), and two things unless their argument is given: a plan that resizes, replaces or deletes running machines all at once (allowOffline; rollout_plan makes the same change online), and deleting the databases of a cluster that lost a failover to copy them again (replaceDatabases). Never pass either on a first call or on your own: only after apply refused, you told the user what is lost, and the user said yes to exactly that.",
    inputSchema: {
      cluster: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/).describe("Cluster name, as in the spec"),
      planId: z.string().describe("The id returned by plan"),
      allowOffline: z.boolean().optional().describe("Accept that the plan resizes, replaces or deletes running machines all at once, taking their workloads offline. Only when the user chose that over rollout_plan, for a cluster nobody uses yet or one whose first apply was cut off"),
      replaceDatabases: z.boolean().optional().describe("Accept that this cluster, which lost a failover, deletes its databases from before it, disks included, and copies them again from the cluster that took over: what it wrote after the failover is lost. Only when the user said yes to that loss"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ cluster, planId, allowOffline, replaceDatabases }) => applyTool(cluster, planId, { allowOffline, replaceDatabases }),
);

server.registerTool(
  "standby_ready",
  {
    title: "Is the cold standby ready",
    description: "For a cold standby (a spec with standby: { of, databases, cold: true }, a cluster that does not exist until it is activated): reads from the backups bucket, with the same keys an activation would use, the newest backup of each database of the main cluster and how old it is, which is what an activation would lose if the main cluster were gone. Changes nothing and costs nothing, unless setDns. Call it after setting up a cold standby, whenever the user asks whether it is ready, and before activate_plan; check takes the same spec for its tokens. For a warm standby (no cold) use status instead. With setDns, and traffic: { witness } in the spec, it also makes the witnesses answer the domains of the apps with the main cluster's address, which they must do before the zone is delegated to them and before any activation (an activation only changes that address): use it once when setting up, and again if the main cluster's load balancer changes address. It refuses once the cold standby was activated.",
    inputSchema: {
      specFile: z.string().describe("Path of the spec of the cold standby"),
      setDns: z.boolean().optional().describe("Also send the witnesses the zone with the domains pointing at the main cluster. Only with traffic: { witness } in the spec"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, setDns }) => {
    const t = await targetAt(specFile);
    await loadCredentials(t.spec);
    return text((await (await import("./cold.js")).readinessReport(t.spec, t.baseDir, setDns)).text);
  },
);

server.registerTool(
  "activate_plan",
  {
    title: "Activate plan",
    description: "For a cold standby (standby with cold: true in its spec), when the main cluster is lost or the user wants to move to it on purpose: plans creating it, as plan does for a first deployment, and lists what activate then does inside it: if the main cluster answers, stop its apps and save a last backup of each database; restore each database from the main cluster's newest backup; start every app; send the visitors of the domains only to this cluster (DNS of the witnesses), or say where to point them. It also says how old each backup is, which is what is lost when the main cluster does not answer, and the monthly cost once created. Changes nothing. Show all of it to the user and say plainly that there is no undo. plan refuses a cold standby; this is the only way to create it. Refuses a spec that is not a cold standby.",
    inputSchema: {
      specFile: z.string().describe("Path of the spec of the cold standby"),
      skipCheck: z.boolean().optional().describe("Plan without trying the credentials first. Only when the user says the check is wrong about a token"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, skipCheck }) => planTool(undefined, specFile, skipCheck, true),
);

server.registerTool(
  "activate",
  {
    title: "Activate the cold standby",
    description: "Activates a cold standby with the plan id of activate_plan: creates its machines (costs money from now on), then stops the main cluster's apps if it answers, restores the databases from its backups, starts every app and sends the visitors here. There is no undo: the main cluster's databases must not be used again. Only call it after the user saw that plan and said explicitly to activate. Takes 15 to 30 minutes or more, mostly creating the machines and loading the backups. When a step fails, it says which; fix it and run activate_plan and activate again: databases already restored stay. It ends with what to change in the specs: this spec loses its standby section and gets the databases in platform, and the old main cluster is destroyed once it answers.",
    inputSchema: {
      cluster: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/).describe("Name of the cold standby cluster, as in its spec"),
      planId: z.string().describe("The id returned by activate_plan"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ cluster, planId }) => applyTool(cluster, planId, {}),
);

/** The spec in that file, and its folder, from which the paths of the spec are read. */
async function specAt(file: string): Promise<{ spec: Spec; baseDir: string }> {
  return (await targets()).specFromFile(file);
}

const likeArg = z.string().optional().describe("Path of the spec of another environment of the same system (test, when this one is production): the variables its apps hold and the ones of this spec lack are listed as missing. Only their names are read");

/** The spec of another environment, read without touching the credentials loaded for this one. */
async function likeAt(file: string): Promise<{ spec: Spec; baseDir: string }> {
  const full = path.resolve(file);
  return { spec: parseSpec(await readFile(full, "utf8")), baseDir: path.dirname(full) };
}

server.registerTool(
  "environment_new",
  {
    title: "New environment from another",
    description: "Writes the spec of a new environment (production, when test exists; or the other way) as a copy of another's, with its own cluster name, in a folder of its own. Creates nothing in any provider and costs nothing: it only writes that file. Call it when the user wants another environment of a system that already has a spec, instead of copying the file by hand: it refuses what would make the two share a name, a folder, a domain or their tokens, and returns what is left to decide (sizes, secret variables, image tags, credentials). Before calling, ask the user the name, the domain or domains of each app that has any and, if the folder is linked to Infisical, the environment of its tokens. Do not use it to change an environment that exists: edit its spec.",
    inputSchema: {
      specFile: z.string().describe("Path of the spec to copy from, such as test/stardust.yaml"),
      name: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/).describe("Name of the new cluster, such as shop-prod"),
      folder: z.string().describe("Folder of the new spec, which must not be the one of specFile, such as prod. Its secrets files go in it"),
      infisicalEnvironment: z.string().optional().describe("Slug of the Infisical environment that holds the tokens of the new cluster and the variables of its apps, such as prod. Required when the spec to copy names one"),
      domains: z.record(z.string(), z.union([z.string(), z.array(z.string()).min(1)])).optional().describe("The domain or domains of each app that has any in the spec to copy, by the name of the app: { web: shop.example.com } or { web: [shop.example.com, www.shop.example.com] }. The new environment needs domains of its own (none of the copy's), but not as many: a test environment of an app with eleven domains can take one"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ specFile, ...o }) => {
    return text((await (await import("./environments.js")).newEnvironment(specFile, o)).text);
  },
);

server.registerTool(
  "environment_diff",
  {
    title: "Compare two environments",
    description: "Says how two environments of the same system differ: each value of their specs that is not the same (sizes, counts, images, domains, plain variables), which secret variables one has and the other lacks (names only, never values), and what both use at once and should each have of their own (a domain, tokens, the same variables, an image tag that moves). Reads only. Call it after environment_new and before the first plan of the new environment, before promoting a version to production, and when something works in one environment and not in the other.",
    inputSchema: { specFile: specFileArg, otherSpecFile: z.string().describe("Path of the spec of the other environment") },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async ({ specFile, otherSpecFile }) => {
    return text(await (await import("./environments.js")).diffEnvironments(specFile, otherSpecFile));
  },
);

server.registerTool(
  "app_secrets",
  {
    title: "Secret variables of the apps",
    description: "Lists the secret variables each app holds in its encrypted file (names only, never values), the ones a .env.example asks for that are missing, and the apps without a secrets file. Reads only. Call it before app_secrets_edit, and after it to confirm.",
    inputSchema: {
      specFile: specFileArg,
      example: z.string().optional().describe("Path of an example env file listing the variables the apps need, from the folder of the spec. Default: .env.example"),
      like: likeArg,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ specFile, example, like }) => {
    const { appSecretsStatus, formatAppSecrets } = await import("./app-secrets.js");
    const reference = like === undefined ? undefined : await likeAt(like);
    const { spec, baseDir } = await specAt(specFile);
    return text(formatAppSecrets(await appSecretsStatus(spec, baseDir, example, reference)));
  },
);

server.registerTool(
  "app_secrets_edit",
  {
    title: "Edit the secret variables of the apps",
    description: "Opens a page on the user's computer where they add, change or delete the secret variables of each app, or import a .env file of their computer by its path. They are saved encrypted in the app's secrets file in the repository and never pass through the chat. Use it instead of ever asking for a value in the conversation. Returns before the user finishes: when they say they saved, call app_secrets to confirm. On a running cluster, the apps get the new values with apps_plan and apps_apply.",
    inputSchema: { specFile: specFileArg, like: likeArg, showLink: showLinkArg },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ specFile, like, showLink }) => {
    const { startAppSecretsPage } = await import("./app-secrets.js");
    const reference = like === undefined ? undefined : await likeAt(like);
    const { spec, baseDir } = await specAt(specFile);
    const after = "It works only on this computer, once, for 10 minutes. Never ask for the values in the chat. When the user says they saved, call app_secrets to confirm, and remind them to commit the secrets files.";
    return text(await offerPage(await startAppSecretsPage(spec, baseDir, { like: reference }), `edit the secret variables of the apps of '${spec.name}'`, after, { showLink }));
  },
);

server.registerTool(
  "apps_workflow",
  {
    title: "Workflow that builds an app",
    description: "Returns the GitHub Actions workflow that builds the image of an app of the spec and pushes it to ghcr.io, where the cluster takes each new version from, and where to save it in the app's repository. Writes nothing: save the file yourself in the repository of the app (which may not be the one of the spec) and tell the user to commit and push it. It needs no secret: it uses the GITHUB_TOKEN of the workflow.",
    inputSchema: {
      spec: specArg,
      app: z.string().describe("Name of an app of the spec"),
      branch: z.string().optional().describe("Branch of the app's repository whose pushes build the image. Default: main. With a branch per environment, call the tool once per environment, with its spec and its branch (develop with the spec of test, main with the one of production): each spec names a different image tag"),
      context: z.string().optional().describe("Folder of the app inside its repository, when the repository holds more than this app. Default: the root"),
      dockerfile: z.string().optional().describe("Dockerfile to build with, from the root of the repository, when it is not <context>/Dockerfile"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ spec, app, branch, context, dockerfile }) => {
    const { workflowFile, workflowFor } = await import("./apps.js");
    const s = parseSpec(spec);
    const found = (s.apps ?? []).find((a) => a.name === app);
    if (!found) throw new Error(`The spec has no app '${app}'. Its apps: ${(s.apps ?? []).map((a) => a.name).join(", ") || "none"}.`);
    const yaml = workflowFor(found, branch, context, dockerfile);
    return text(`Save this as ${workflowFile(app, branch)} in the repository of '${app}', then commit and push it to ${branch ?? "main"} (GitHub runs it from the branch that is pushed, so the file must be in that branch). It publishes ${found.image}: the environment whose spec names that image follows this branch. If the package in ghcr.io is private, the cluster pulls it with STARDUST_REGISTRY_USER and STARDUST_REGISTRY_TOKEN (see requirements); a public package needs neither.\n\n${yaml}`);
  },
);

server.registerTool(
  "deploy_workflow",
  {
    title: "Workflow that deploys the cluster from GitHub",
    description: "For a team: returns the GitHub Actions workflow that plans every change of the spec in its pull request (the plan and the cost as a comment) and applies a plan someone with write access chose, only if the cluster has not changed since it was reviewed. So nobody needs the deploy token on their computer. Call it only for a cluster already created from this computer, with its folder linked to an Infisical project (infisical init) that holds stardust's credentials: it also saves the access to the cluster there (STARDUST_ACCESS_<NAME>, administrator access: that project must be given only to who deploys). Writes no file: save the workflow in the repository of the spec and tell the user to push it and to add the secrets INFISICAL_CLIENT_ID and INFISICAL_CLIENT_SECRET of a machine identity of that project (docs/ci.md). DigitalOcean only.",
    inputSchema: {
      specFile: specFileArg,
      branch: z.string().optional().describe("Branch whose pushes are planned for applying. Default: main"),
      environment: z.string().optional().describe("A GitHub environment with required reviewers that must approve each apply. Only on plans of GitHub that allow it (public repositories, or Team and above)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, branch, environment }) => {
    const { spec } = await specAt(specFile);
    const { deployWorkflowCommand } = await import("./ci-commands.js");
    const { workflow, shared, target } = await deployWorkflowCommand(specFile, spec, { branch, environment });
    return text(`${shared}
Save this as ${target} in the repository of the spec, then commit and push it. Its secrets INFISICAL_CLIENT_ID and INFISICAL_CLIENT_SECRET come from a machine identity of the Infisical project (docs/ci.md).

${workflow}`);
  },
);

/** The spec of that file as a target of cluster-changes.ts, with its credentials loaded. */
async function targetAt(specFile: string) {
  const full = path.resolve(specFile);
  const specText = await readFile(full, "utf8");
  const spec = parseSpec(specText);
  const f = findings(spec);
  if (f.hasErrors) throw new Error(f.report);
  await loadCredentials(spec);
  return { spec, specText, baseDir: path.dirname(full) };
}

const reviewId = z.string().describe("The id returned by the matching _plan tool");

server.registerTool(
  "apps_plan",
  {
    title: "Apps plan",
    description: "For a running cluster: says what deploying the apps of the spec again would change (images, secret variables, apps added or deleted) and returns an id. Changes nothing, and never touches machines. Use it after app_secrets_edit, a new image tag or an app added or removed in the spec; show it to the user before apps_apply.",
    inputSchema: { specFile: specFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { previewAppsChange } = await import("./cluster-changes.js");
    return text(await previewAppsChange(await targetAt(specFile)));
  },
);

server.registerTool(
  "apps_apply",
  {
    title: "Apps apply",
    description: "Deploys the apps of the spec to the running cluster as apps_plan described: running apps restart one replica at a time, and apps no longer in the spec are deleted. Only call it with the id of an apps_plan the user has seen and approved; it refuses if the spec or its secrets files changed since.",
    inputSchema: {
      specFile: specFileArg,
      planId: reviewId,
      email: z.string().optional().describe("E-mail for the Let's Encrypt certificates of the apps' domains, the first time a domain is published"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ specFile, planId, email }) => {
    const { applyAppsChange } = await import("./cluster-changes.js");
    const { checkEmail } = await import("./ingress.js");
    checkEmail(email);
    return text(await applyAppsChange(await targetAt(specFile), planId, { ...(email ? { email } : {}) }));
  },
);

server.registerTool(
  "platform_plan",
  {
    title: "Platform plan",
    description: "For a running cluster: says what of the platform section of the spec (volumes, MySQL and PostgreSQL databases, Redis for queues, self-hosted Convex) would be installed because it is missing, as the numbered steps platform_apply runs in order, and returns an id. Changes nothing; it never deletes a database. An existing PostgreSQL database gets the instances of the spec when they changed (a standby needs 2 on the main). A Convex stores its data in a PostgreSQL database of the same platform and runs as one single-node backend; with cloudDomain and siteDomain it is published over HTTPS. Use it when platform was added to the spec of a cluster already deployed, the instances of a database changed, a Convex was added, or telemetry was added, changed or taken out (with telemetry, an exporter for each MySQL and Redis and a watcher that keeps them as databases come and go; metricsPorts and exporters turn parts off); show it to the user before platform_apply.",
    inputSchema: { specFile: specFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { previewPlatformChange } = await import("./cluster-changes.js");
    return text(await previewPlatformChange(await targetAt(specFile)));
  },
);

server.registerTool(
  "platform_apply",
  {
    title: "Platform apply",
    description: "Installs in the running cluster what platform_plan described. Only call it with the id of a platform_plan the user has seen and approved; it refuses if the spec changed since. It can take several minutes per database. Pass email the first time a Convex is published over HTTPS (cloudDomain/siteDomain), for its Let's Encrypt certificate.",
    inputSchema: { specFile: specFileArg, planId: reviewId, email: z.string().optional().describe("E-mail for the Let's Encrypt certificate of a published Convex's domains, the first time one is published") },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, planId, email }) => {
    const { applyPlatformChange } = await import("./cluster-changes.js");
    const { checkEmail } = await import("./ingress.js");
    checkEmail(email);
    return text(await applyPlatformChange(await targetAt(specFile), planId, email));
  },
);

const engineArg = z.enum(["postgres", "mysql"]).describe("The kind of database");
const restoreArgs = {
  specFile: specFileArg,
  engine: engineArg,
  name: z.string().describe("Name of the new database; never an existing one"),
  from: z.string().describe("The database whose copies are used (see database_backups)"),
  fromCluster: z.string().optional().describe("The cluster that had it, when it is another one (for example a cluster that was lost)"),
  at: z.string().optional().describe("Use the newest copy from before this moment (ISO date and time); without it, the newest"),
  size: z.number().int().positive().optional().describe("Disk of each instance in GiB. Default: 10"),
  instances: z.number().int().positive().optional().describe("PostgreSQL only: copies kept in sync. Default: 2"),
};

server.registerTool(
  "database_backups",
  {
    title: "Database backups",
    description: "Lists the copies of the PostgreSQL or MySQL databases of a cluster that can be recovered, from the backup storage. Reads only. Use it before database_restore_plan, or to check that backups are happening.",
    inputSchema: { ...byName, engine: engineArg, fromCluster: z.string().optional().describe("Another cluster whose copies to list, for example one that was lost") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile, cluster, engine: which, fromCluster }) => {
    const { listBackups } = await import("./database-tools.js");
    return text(await listBackups((await (await targets()).clusterWithCredentials({ specFile, cluster })).spec, which, fromCluster));
  },
);

server.registerTool(
  "database_backup",
  {
    title: "Back up a database now",
    description: "Saves a full copy of a database of the running cluster now, besides the automatic ones (continuous for PostgreSQL, daily for MySQL). It changes no data. Use it before a risky change, such as a migration.",
    inputSchema: { specFile: specFileArg, engine: engineArg, name: z.string().describe("The database") },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, engine: which, name }) => {
    const { backupNow } = await import("./database-tools.js");
    return text(await backupNow((await targetAt(specFile)).spec, which, name));
  },
);

server.registerTool(
  "database_restore_plan",
  {
    title: "Database restore plan",
    description: "Says what restoring a copy into a NEW database would create, and its cost, and returns an id. Changes nothing. A restore never writes over a database: the app is pointed at the new one afterwards. Show it to the user before database_restore.",
    inputSchema: restoreArgs,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile, ...args }) => {
    const { previewRestore } = await import("./database-tools.js");
    return text(await previewRestore((await targetAt(specFile)).spec, args));
  },
);

server.registerTool(
  "database_restore",
  {
    title: "Restore a database",
    description: "Creates the new database database_restore_plan described, with the data of the copy. Only call it with the id of a database_restore_plan the user has seen and approved, and the same arguments; it can take several minutes.",
    inputSchema: { ...restoreArgs, planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, planId, ...args }) => {
    const { restore } = await import("./database-tools.js");
    return text(await restore((await targetAt(specFile)).spec, args, planId));
  },
);

/** Where the reviews of a target are kept: the folder given (a witness's), or the cluster's. */
const reviewDir = (t: { spec: Holder; dir?: string }): string => t.dir ?? engine.workdir(t.spec as Spec);

/** A description shown before a change, with the id that lets the change go ahead (reviewed.ts). */
async function reviewed(t: { spec: Holder; specText: string; dir?: string }, kind: string, lines: string[], extra: unknown = null): Promise<string> {
  const { saveReview } = await import("./reviewed.js");
  const id = await saveReview(reviewDir(t), kind, [t.specText, extra]);
  return [...lines, `To do it, call ${kind === "failover" ? "failover" : `${kind}_apply`} with the id ${id}, valid for 15 minutes, after the user approves.`].join("\n");
}

async function approved(t: { spec: Holder; specText: string; dir?: string }, kind: string, id: string, extra: unknown = null): Promise<void> {
  const { takeReview } = await import("./reviewed.js");
  await takeReview(reviewDir(t), kind, id, [t.specText, extra]);
}

server.registerTool(
  "cloudflare_setup_plan",
  {
    title: "Cloudflare credentials plan",
    description: "Says which Cloudflare credentials of the spec stardust would create itself from STARDUST_CLOUDFLARE_SETUP_TOKEN, instead of the user making them in the dashboard: the token of the monitor and of the load balancer, and for the backups an R2 bucket with a key limited to it (and STARDUST_BACKUP_PASSWORD if missing). Only what is not set yet. Returns an id; creates nothing. Call it when requirements lists those as missing and the user has, or agrees to create, the setup token (requirements shows its two permissions). Not for backups outside R2 (for Spaces, spaces_setup_plan), nor for provider tokens: DigitalOcean and Hetzner tokens cannot be created by API.",
    inputSchema: { specFile: specFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { describeSetup, planSetup } = await import("./cloudflare-setup.js");
    const t = await targetAt(specFile);
    const plan = await planSetup(t.spec);
    const lines = describeSetup(t.spec, plan);
    if (!plan.sets.length) return text(lines.join("\n"));
    await mkdir(engine.workdir(t.spec), { recursive: true });
    return text(await reviewed(t, "cloudflare_setup", [...lines, `They are kept in ${newCredentialsKeeper(t.spec, t.baseDir).where}; their values never appear here.`]));
  },
);

server.registerTool(
  "cloudflare_setup_apply",
  {
    title: "Cloudflare credentials apply",
    description: "Creates in Cloudflare what cloudflare_setup_plan described and keeps the new values (encrypted, or in the linked Infisical project); never shows them. Only call it with the id of a cloudflare_setup_plan the user approved. Then call check: it tries the new token and key.",
    inputSchema: { specFile: specFileArg, planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, planId }) => {
    const { runSetup } = await import("./cloudflare-setup.js");
    const t = await targetAt(specFile);
    const keep = newCredentialsKeeper(t.spec, t.baseDir);
    await approved(t, "cloudflare_setup", planId);
    const { values, lines } = await runSetup(t.spec);
    return text([...lines, await keep.save(values), "Next: check, to try them."].join("\n"));
  },
);

server.registerTool(
  "spaces_setup_plan",
  {
    title: "Spaces key plan",
    description: "For a spec with databases: says which Spaces bucket of DigitalOcean stardust would create for the backups from STARDUST_DO_SPACES_SETUP_TOKEN, with a key limited to it (and STARDUST_BACKUP_PASSWORD if missing), instead of the user making the key in the panel. Only when the backup key is not set and the backups do not go elsewhere. Returns an id; creates nothing. Call it when requirements lists the backup keys as missing and the user prefers Spaces to R2 (for R2, cloudflare_setup_plan), and has, or agrees to create, the setup token (requirements shows its scopes). The bucket goes to the cluster's region if Spaces has it, else nyc3; STARDUST_BACKUP_ENDPOINT and STARDUST_BACKUP_BUCKET, if set, choose the region and the name.",
    inputSchema: { specFile: specFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { describeSpacesSetup, planSpacesSetup } = await import("./spaces-setup.js");
    const t = await targetAt(specFile);
    const plan = await planSpacesSetup(t.spec, engine.workdir(t.spec));
    const lines = describeSpacesSetup(t.spec, plan);
    if (!plan.sets.length) return text(lines.join("\n"));
    return text(await reviewed(t, "spaces_setup", [...lines, `They are kept in ${newCredentialsKeeper(t.spec, t.baseDir).where}; their values never appear here.`]));
  },
);

server.registerTool(
  "spaces_setup_apply",
  {
    title: "Spaces key apply",
    description: "Creates the Spaces bucket and the key limited to it that spaces_setup_plan described, and keeps the values (encrypted, or in the linked Infisical project); never shows them. Only call it with the id of a spaces_setup_plan the user approved. Then call check: it tries the key.",
    inputSchema: { specFile: specFileArg, planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, planId }) => {
    const { runSpacesSetup } = await import("./spaces-setup.js");
    const t = await targetAt(specFile);
    const keep = newCredentialsKeeper(t.spec, t.baseDir);
    await approved(t, "spaces_setup", planId);
    const { values, lines } = await runSpacesSetup(t.spec, engine.workdir(t.spec));
    const saved = Object.keys(values).length ? [await keep.save(values)] : [];
    return text([...lines, ...saved, "Next: check, to try the key."].join("\n"));
  },
);

server.registerTool(
  "gcp_setup_plan",
  {
    title: "Google Cloud project plan",
    description: "For a spec on Google Cloud: says what stardust would prepare in the Google Cloud project with the user's own gcloud session (gcloud installed and `gcloud auth login` done), instead of the manual steps: create the project if it does not exist, link a billing account, enable the APIs, make sure the network 'default' exists, upload the Talos image, create the custom role of the autoscaler, and one service account per credential not set yet (deploy, disks, autoscaler) with only the roles requirements lists, each with a new JSON key. Returns an id; changes nothing. Call it when requirements lists GOOGLE_CREDENTIALS or the other Google keys as missing, or the user has no project yet. The project is GOOGLE_PROJECT if set, else `project`, else a new id from the cluster name; pass `billingAccount` only when the plan says the user has several.",
    inputSchema: {
      specFile: specFileArg,
      project: z.string().optional().describe("Project id to use or create, when GOOGLE_PROJECT is not set."),
      billingAccount: z.string().optional().describe("Billing account id (XXXXXX-XXXXXX-XXXXXX) to link, when the plan says there are several."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile, project, billingAccount }) => {
    const { describeGcpSetup, gcpSetupDone, planGcpSetup } = await import("./gcp-setup.js");
    const t = await targetAt(specFile);
    const plan = await planGcpSetup(t.spec, engine.workdir(t.spec), { project, billingAccount });
    const lines = describeGcpSetup(t.spec, plan);
    if (gcpSetupDone(plan)) return text([...lines, "Nothing to do: the project is ready. Next: check."].join("\n"));
    return text(await reviewed(t, "gcp_setup", [...lines, `New keys are kept in ${newCredentialsKeeper(t.spec, t.baseDir).where}; their values never appear here.`], plan.project));
  },
);

server.registerTool(
  "gcp_setup_apply",
  {
    title: "Google Cloud project apply",
    description: "Does in Google Cloud what gcp_setup_plan described, with the user's gcloud session, and keeps GOOGLE_PROJECT and the new keys (encrypted, or in the linked Infisical project); never shows them. Uploading the Talos image takes a few minutes. Only call it with the id of a gcp_setup_plan the user approved. Then call check. If it stops halfway, plan again: it goes on from where it is.",
    inputSchema: { specFile: specFileArg, planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, planId }) => {
    const { chosenProject, runGcpSetup } = await import("./gcp-setup.js");
    const t = await targetAt(specFile);
    const dir = engine.workdir(t.spec);
    await approved(t, "gcp_setup", planId, await chosenProject(dir));
    const { values, lines } = await runGcpSetup(t.spec, dir);
    const saved = Object.keys(values).length ? [await newCredentialsKeeper(t.spec, t.baseDir).save(values)] : [];
    return text([...lines, ...saved, "Next: check, to try the new keys."].join("\n"));
  },
);

/** A cluster spec, or a witness spec, with its credentials loaded and the folder of its reviews. */
async function holderAt(specFile: string): Promise<{ spec: Holder; specText: string; baseDir: string; dir: string }> {
  const full = path.resolve(specFile);
  const specText = await readFile(full, "utf8");
  if (!/^witness:/m.test(specText)) {
    const t = await targetAt(specFile);
    return { ...t, dir: engine.workdir(t.spec) };
  }
  const { w } = await witnessAt(specFile);
  return { spec: w, specText, baseDir: path.dirname(full), dir: (await import("./witness/index.js")).witnessDir(w) };
}

server.registerTool(
  "vultr_setup_plan",
  {
    title: "Vultr users plan",
    description: "For a spec on Vultr: says which Vultr users stardust would create from STARDUST_VULTR_SETUP_KEY instead of the user making them in the panel (the deploy user, and those kept in the cluster: autoscaler and disks), each a service user with a policy of only the permissions requirements lists and its API key, and what it would change in their Access Control (the deploy user allows adminCidrs; the others, the addresses of the nodes). Only keys not set yet; returns an id, changes nothing. Call it when requirements lists Vultr keys as missing and the user has, or agrees to create, the setup key; and again after apply or after nodes are replaced, to allow the new addresses of the nodes (until then disks stay Pending and the autoscaler fails). It takes a witness spec on Vultr too: one user with the witness's permissions, allowing the adminCidrs of the witness spec (required). Call it again when the spec of a cluster it made the users for needs something new (a load balancer): it says which user's policy gains what.",
    inputSchema: { specFile: specFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const v = await import("./vultr-setup.js");
    const t = await holderAt(specFile);
    const plan = await v.planVultrSetup(t.spec, process.env, fetch, v.holderNodes(t.spec));
    const lines = v.describeVultrSetup(t.spec, plan);
    if (!plan.users.some((u) => !u.id || u.key || u.allow.length || u.disallow.length)) return text(lines.join("\n"));
    await mkdir(t.dir, { recursive: true });
    return text(await reviewed(t, "vultr_setup", [...lines, `New keys are kept in ${newCredentialsKeeper(t.spec, t.baseDir).where}; their values never appear here.`]));
  },
);

server.registerTool(
  "vultr_setup_apply",
  {
    title: "Vultr users apply",
    description: "Creates the Vultr users, policies and keys, and changes the Access Control, that vultr_setup_plan described; keeps the new keys (encrypted, or in the linked Infisical project) and never shows them. Only call it with the id of a vultr_setup_plan the user approved. Then call check.",
    inputSchema: { specFile: specFileArg, planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, planId }) => {
    const v = await import("./vultr-setup.js");
    const t = await holderAt(specFile);
    const keep = newCredentialsKeeper(t.spec, t.baseDir);
    await approved(t, "vultr_setup", planId);
    const { values, lines } = await v.runVultrSetup(t.spec, process.env, fetch, v.holderNodes(t.spec));
    const saved = Object.keys(values).length ? [await keep.save(values)] : [];
    return text([...lines, ...saved, "Next: check, to try them."].join("\n"));
  },
);

server.registerTool(
  "failover_plan",
  {
    title: "Failover plan",
    description: "For the cluster that stands by for another (a pair section, or a standby section): says what making it the main cluster would do (stop the apps of the main one if it answers, promote the database copies, start its apps, send the visitors to it; with a pair or standby without databases, whose apps use one outside both clusters, there is nothing to promote) and returns an id. Changes nothing. Use it when the main cluster is lost, or to move on purpose; show it whole to the user before failover. With a pair, which cluster stands by is read from the clusters: it refuses the one that is already the main one, unless a failover to it stopped half way, which it would finish.",
    inputSchema: { specFile: z.string().describe("Path of the spec of the cluster that stands by: of a pair, the one that is not the main cluster now (plan of either says which)") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { describeFailover } = await import("./operations.js");
    const t = await targetAt(specFile);
    return text(await reviewed(t, "failover", await describeFailover(t.spec, t.baseDir)));
  },
);

server.registerTool(
  "failover",
  {
    title: "Failover",
    description: "Makes the standby cluster the main one, as failover_plan described. There is no undo: the old main cluster must not be used again. Only call it with the id of a failover_plan, after the user said explicitly to fail over to that cluster. Afterwards, with a pair section no spec changes: the old main cluster becomes the standby when its plan and apply are run again, which deletes its databases from before and copies them from this one (its plan says so; a pair without databases deletes nothing). With a standby section instead, it must come out of this cluster's spec and its databases go in its platform section; the old main cluster can then stand by for this one, or be destroyed.",
    inputSchema: { specFile: z.string().describe("Path of the spec of the cluster that stands by"), planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ specFile, planId }) => {
    const { runFailover } = await import("./operations.js");
    const t = await targetAt(specFile);
    await approved(t, "failover", planId);
    return text(await runFailover(t.spec, t.baseDir, () => {}));
  },
);

server.registerTool(
  "monitor_plan",
  {
    title: "Monitor plan",
    description: "Says what watching a cluster from outside would set up (the monitor of the spec's monitor section, Cloudflare or a witness, and a job in the cluster that reports every minute whether its database replicas are in sync), or with remove, what stopping it would do; returns an id. Changes nothing. Show it to the user before monitor_apply.",
    inputSchema: { specFile: specFileArg, remove: z.boolean().default(false).describe("Stop watching the cluster instead") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile, remove }) => {
    const { describeMonitor } = await import("./operations.js");
    const t = await targetAt(specFile);
    return text(await reviewed(t, "monitor", await describeMonitor(t.spec, t.baseDir, remove), { remove }));
  },
);

server.registerTool(
  "monitor_apply",
  {
    title: "Monitor apply",
    description: "Sets up, or with remove stops, the watching monitor_plan described. Only call it with the id of a monitor_plan the user approved, and the same remove.",
    inputSchema: { specFile: specFileArg, remove: z.boolean().default(false), planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, remove, planId }) => {
    const { runMonitor } = await import("./operations.js");
    const t = await targetAt(specFile);
    await approved(t, "monitor", planId, { remove });
    return text(await runMonitor(t.spec, t.baseDir, remove, () => {}));
  },
);

const cacheFileArg = z.string().describe("Path of the cache spec file (it starts with cache:)");

/** The cache of that file, with the credentials kept for it loaded. */
async function cacheAt(file: string) {
  const { parseCache } = await import("./cache/spec.js");
  const c = parseCache(await readFile(path.resolve(file), "utf8"));
  await loadCredentials(c);
  return { c, cache: await import("./cache/index.js") };
}

server.registerTool(
  "cache_plan",
  {
    title: "Cache plan",
    description: "For a cache spec (it starts with cache:, docs/cache.md): what a deployment downloads, kept in the provider's account. The Talos image, so that every cluster naming it (cache: <file> in its spec) boots its machines from it instead of uploading its own, which takes 2 to 5 minutes of each first apply (measured: a full apply went from 16 min 31 s to 7 min 45 s). Plans creating or changing the cache and returns a plan id and what it costs a month. Changes nothing. Its token is kept like a cluster's: requirements, credentials and check take the cache spec too. With registry: {} in its spec it also creates a small machine that keeps a copy of the container images the clusters pull (about 8 USD a month). It does not make an apply faster (measured: the same, or a few seconds slower); what it gives is that a redeploy no longer depends on four outside registries answering: cut off from them, it served every image of a deployment. The nodes pull from the registries themselves when it does not have an image, and private images are never kept in it; when its machine is down every pull waits minutes for it, which plan and rollout_plan warn about. A cache with a registry is planned and applied from the folder its clusters are deployed from. Offer a cache when the user will create clusters more than once in an account (test and production, a standby, redeploying after a loss); DigitalOcean only for now. Show the plan to the user before cache_apply.",
    inputSchema: { specFile: cacheFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { c, cache } = await cacheAt(specFile);
    const plan = await cache.planCache(c);
    const changes = (["create", "update", "replace", "delete"] as const).filter((k) => plan[k].length).map((k) => `${k}: ${plan[k].join(", ")}`);
    return text([`Cache '${c.name}' on ${c.provider}:`, ...(changes.length ? changes : ["no changes"]), ...plan.notes, `To do it, call cache_apply with the plan id ${plan.planId} after the user approves.`].join("\n"));
  },
);

server.registerTool(
  "cache_apply",
  {
    title: "Cache apply",
    description: "Creates or changes the cache as cache_plan described: uploading a Talos image takes 2 to 5 minutes, and keeping it costs cents each month. Only call it with the plan id of a cache_plan the user approved. Afterwards, each cluster that should use it gets cache: <this file> in its spec, before its plan.",
    inputSchema: { specFile: cacheFileArg, planId: z.string().describe("The plan id returned by cache_plan") },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ specFile, planId }) => {
    const { c, cache } = await cacheAt(specFile);
    return text(`${await cache.applyCache(c, planId, cache.cacheDir(c), specFile)}\nNext, in the spec of each cluster: cache: ${path.basename(specFile)}, then plan. It is used by the machines created from then on.`);
  },
);

server.registerTool(
  "cache_fill",
  {
    title: "Fill the cache's registry",
    description: "For a cache with a registry and a cluster that is already running: makes the registry fetch and keep every image the nodes of that cluster hold, so creating the cluster again finds them in the cache even when the registries of origin do not answer. The registry only keeps what a node pulled through it, so use this for a cluster that existed before the registry, or after adding registry to a cache; a cluster created with the registry already filled it as it deployed. It runs a job in the cluster for a few minutes and deletes nothing. Private images are not kept (the registry mirrors without credentials): it lists them, and that is expected.",
    inputSchema: { specFile: cacheFileArg, clusterFile: z.string().describe("Path of the spec file of the running cluster whose images to keep") },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, clusterFile }) => {
    const { c, cache } = await cacheAt(specFile);
    const t = await targetAt(clusterFile);
    const dir = engine.workdir(t.spec);
    if (!(await engine.loadApplied(dir))) throw new Error(`Cluster '${t.spec.name}' is not deployed from here. Deploy it first with plan and apply.`);
    const { fillCache } = await import("./cache/fill.js");
    return text((await fillCache(await cache.mirrorOf(c), (args, stdin) => engine.kubectl(dir, args, stdin))).join("\n"));
  },
);

server.registerTool(
  "cache_remove_plan",
  {
    title: "Cache remove plan",
    description: "Says what deleting the cache would do (its Talos images go; the clusters that name it keep running but cannot create a machine until the cache line leaves their specs) and returns an id. Changes nothing. Show it to the user before cache_remove.",
    inputSchema: { specFile: cacheFileArg },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ specFile }) => {
    const { c, cache } = await cacheAt(specFile);
    const { saveReview } = await import("./reviewed.js");
    const id = await saveReview(cache.cacheDir(c), "cache_remove", c.name);
    return text([`Would delete cache '${c.name}': the Talos images it keeps in ${c.provider}.`, ...(await cache.removalWarnings(c)), `To do it, call cache_remove with the id ${id}, valid for 15 minutes, after the user approves.`].join("\n"));
  },
);

server.registerTool(
  "cache_remove",
  {
    title: "Remove the cache",
    description: "Deletes the cache as cache_remove_plan described. Only call it with the id of a cache_remove_plan the user approved.",
    inputSchema: { specFile: cacheFileArg, planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ specFile, planId }) => {
    const { c, cache } = await cacheAt(specFile);
    const { takeReview } = await import("./reviewed.js");
    await takeReview(cache.cacheDir(c), "cache_remove", planId, c.name);
    return text(await cache.destroyCache(c));
  },
);

const witnessFileArg = z.string().describe("Path of the witness spec file (it starts with witness:)");

/** The witness of that file, with the credentials kept for it loaded. */
async function witnessAt(file: string) {
  const { parseWitness } = await import("./witness/spec.js");
  const w = parseWitness(await readFile(path.resolve(file), "utf8"));
  await loadCredentials(w);
  return { w, witness: await import("./witness/index.js") };
}

server.registerTool(
  "witness_plan",
  {
    title: "Witness plan",
    description: "For a witness spec (a small machine on a third provider that the clusters report to, docs/witness.md: hetzner, vultr, digitalocean or gcp, best one none of its clusters uses): plans creating or changing it and returns a plan id and what it would cost. Changes nothing. Its token is kept like a cluster's: requirements, credentials and check take the witness spec too. Telemetry can be kept on digitalocean, vultr and gcp, not hetzner. With telemetry it also alerts on the metrics (a cluster that stops sending, disks, memory, nodes, databases, restarts, missing replicas), with the thresholds of telemetry.alerts; changing disk or alerts replaces its machine (about 3 minutes without watching the clusters). Show the plan to the user before witness_apply.",
    inputSchema: { specFile: witnessFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { w, witness } = await witnessAt(specFile);
    const plan = await witness.planWitness(w);
    const changes = (["create", "update", "replace", "delete"] as const).filter((k) => plan[k].length).map((k) => `${k}: ${plan[k].join(", ")}`);
    return text([`Witness '${w.name}' on ${w.provider}, ${w.region}:`, ...(changes.length ? changes : ["no changes"]), ...plan.notes, `To do it, call witness_apply with the plan id ${plan.planId} after the user approves.`].join("\n"));
  },
);

server.registerTool(
  "witness_apply",
  {
    title: "Witness apply",
    description: "Creates or changes the witness as witness_plan described; it costs money while it runs. Only call it with the plan id of a witness_plan the user approved. It refuses a plan that deletes the volume of the metrics unless deleteMetrics is given: never pass it on your own, only after the user was told every metric is lost and said yes to that. Afterwards, each cluster it watches gets monitor: { witness: <this file> } in its spec and monitor_plan / monitor_apply.",
    inputSchema: {
      specFile: witnessFileArg,
      planId: z.string().describe("The plan id returned by witness_plan"),
      deleteMetrics: z.boolean().optional().describe("Accept that the plan deletes the volume of the metrics, with every metric kept on it. Only when the user said yes to that loss"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ specFile, planId, deleteMetrics }) => {
    const { w, witness } = await witnessAt(specFile);
    return text(`${await witness.applyWitness(w, planId, { deleteMetrics, specFile })}\nNext, in the spec of each cluster: monitor: { witness: ${path.basename(specFile)} }, then monitor_plan and monitor_apply.${w.telemetry ? ` For its metrics, platform: { telemetry: { witness: ${path.basename(specFile)} } }, then platform_plan and platform_apply.` : ""}`);
  },
);

server.registerTool(
  "witness_test",
  {
    title: "Witness test alert",
    description: "Makes the witness send a test alert through its channels (email, ntfy), so the user can see it arrives. Changes nothing.",
    inputSchema: { specFile: witnessFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { w, witness } = await witnessAt(specFile);
    const password = process.env.STARDUST_BACKUP_PASSWORD?.trim();
    if (!password) throw new Error("The test needs STARDUST_BACKUP_PASSWORD, the witness's key: save it with credentials for the witness spec.");
    return text(await witness.testWitness(w, password));
  },
);

server.registerTool(
  "witness_remove_plan",
  {
    title: "Witness remove plan",
    description: "Says what deleting the witness would do (its machine, address and certificate go; the clusters that report to it stop being watched) and returns an id. Changes nothing. Show it to the user before witness_remove.",
    inputSchema: { specFile: witnessFileArg },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ specFile }) => {
    const { w, witness } = await witnessAt(specFile);
    const { saveReview } = await import("./reviewed.js");
    const id = await saveReview(witness.witnessDir(w), "witness_remove", w.name);
    return text(`Would delete witness '${w.name}': ${witness.removalNote(w)}; remove monitor and platform.telemetry from their specs too.\nTo do it, call witness_remove with the id ${id}, valid for 15 minutes, after the user approves.`);
  },
);

server.registerTool(
  "witness_remove",
  {
    title: "Remove the witness",
    description: "Deletes the witness as witness_remove_plan described. Only call it with the id of a witness_remove_plan the user approved.",
    inputSchema: { specFile: witnessFileArg, planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ specFile, planId }) => {
    const { w, witness } = await witnessAt(specFile);
    const { takeReview } = await import("./reviewed.js");
    await takeReview(witness.witnessDir(w), "witness_remove", planId, w.name);
    return text(await witness.destroyWitness(w));
  },
);

/** The Grafana pages served from this process, one per witness. */
const telemetryPages = new Map<string, import("./witness/telemetry-client.js").TelemetryPage>();

/** Where a witness answers, from the folder of its state. */
const endpointOf = async (w: import("./witness/spec.js").Witness, dir: string) => {
  const { witnessEndpoint } = await import("./witness/index.js");
  return () => witnessEndpoint(w, dir);
};

const telemetryPassword = (): string => {
  const password = process.env.STARDUST_BACKUP_PASSWORD?.trim();
  if (!password) throw new Error("Reading the telemetry needs STARDUST_BACKUP_PASSWORD, the witness's key: save it with credentials for the witness spec.");
  return password;
};

server.registerTool(
  "telemetry_query",
  {
    title: "Telemetry query",
    description: "Runs an instant PromQL query on the metrics a witness with telemetry keeps (docs/telemetry.md) and returns one line per series. Use it to answer questions about the clusters that send their metrics there (platform.telemetry in their specs): CPU, memory, disk of nodes, restarts, databases. Every series has a cluster label. Examples: sum by (cluster, instance) (rate(node_cpu_seconds_total{mode!=\"idle\"}[5m])); kube_pod_container_status_restarts_total > 0; pg_up; mysql_up; redis_up. Give the witness by specFile, by its name (witness), or as the one a cluster sends its telemetry to (cluster). Changes nothing. When the answer starts with a Warning that the witness's volume of metrics is nearly full, tell the user before the answer: recent data may be missing; a bigger disk in the witness spec fixes it.",
    inputSchema: { ...witnessByName, query: z.string().min(1).describe("A PromQL (MetricsQL) expression") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ query, ...which }) => {
    const { w, dir } = await (await targets()).witnessTarget(which);
    const { queryTelemetry } = await import("./witness/telemetry-client.js");
    return text(await queryTelemetry(w, telemetryPassword(), query, { find: await endpointOf(w, dir) }));
  },
);

server.registerTool(
  "telemetry_logs",
  {
    title: "Telemetry logs",
    description: "Runs a LogsQL query on the logs a witness with telemetry keeps (docs/telemetry.md): every pod's lines from the clusters that send telemetry to it, with secrets taken out. Returns the newest `limit` lines since `since`, oldest first, as: time cluster namespace/pod [container] message. Use it for past logs: what a pod said before it was replaced or died, an app's errors over hours, or a cluster that is down or destroyed (the logs stay on the witness). Fields: cluster, namespace, pod, container, app (the stardust app), node, stream (stdout/stderr); words match whole words, i(word) any case. Examples: app:=web i(error); cluster:=shop pod:=\"web-5d9f-abc\"; namespace:=databases i(error) OR i(fatal). Give the witness by specFile, by its name (witness), or as the one a cluster sends its telemetry to (cluster). For one app or database of one cluster, logs builds this query itself. Changes nothing.",
    inputSchema: {
      ...witnessByName,
      query: z.string().min(1).describe("A LogsQL query, such as app:=web i(error)"),
      since: z.string().regex(/^\d+[mhd]$/).default("24h").describe("How far back: 30m, 6h, 7d"),
      limit: z.number().int().min(1).max(1000).default(100).describe("At most this many lines, the newest"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ query, since, limit, ...which }) => {
    const { w, dir } = await (await targets()).witnessTarget(which);
    const { queryLogs } = await import("./witness/logs-client.js");
    return text(await queryLogs(w, telemetryPassword(), query, { since, limit, find: await endpointOf(w, dir) }));
  },
);

server.registerTool(
  "telemetry_open",
  {
    title: "Open telemetry dashboards",
    description: "Serves the Grafana of a witness with telemetry on this computer and returns an address for the user to open in their browser: no password, the key stays here. It stays up 2 hours or until this server stops; calling it again gives a new address. Call it when the user wants to see the dashboards; to answer a question yourself, use telemetry_query. The witness by specFile, name (witness) or a cluster's (cluster).",
    inputSchema: witnessByName,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (which) => {
    const { w, dir } = await (await targets()).witnessTarget(which);
    const { openTelemetry } = await import("./witness/telemetry-client.js");
    telemetryPages.get(w.name)?.close();
    const page = await openTelemetry(w, telemetryPassword(), { find: await endpointOf(w, dir) });
    telemetryPages.set(w.name, page);
    return text(`Grafana of witness '${w.name}': ${page.url}
Give the user this address to open in their browser; it works only on this computer, for 2 hours.`);
  },
);

server.registerTool(
  "restore_state_plan",
  {
    title: "Restore state plan",
    description: "For when plan, apply or destroy fail because the cluster that keeps its own state cannot be reached (for example its machines are gone): says how old the copy of the state on this computer is, whether the cluster answers, and returns an id. Changes nothing. Show it to the user before restore_state.",
    inputSchema: { specFile: specFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { describeStateRestore } = await import("./operations.js");
    const t = await targetAt(specFile);
    const lines = await describeStateRestore(t.spec);
    const { saveReview } = await import("./reviewed.js");
    const id = await saveReview(engine.workdir(t.spec), "restore_state", t.spec.name);
    return text([...lines, `To do it, call restore_state with the id ${id}, valid for 15 minutes, after the user approves.`].join("\n"));
  },
);

server.registerTool(
  "restore_state",
  {
    title: "Restore state",
    description: "Replaces the state of the cluster with the copy on this computer, as restore_state_plan described, so plan, apply and destroy work again. Only call it with the id of a restore_state_plan the user approved; then usually destroy_plan or plan follows.",
    inputSchema: { specFile: specFileArg, planId: reviewId },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  async ({ specFile, planId }) => {
    const { runStateRestore } = await import("./operations.js");
    const t = await targetAt(specFile);
    const { takeReview } = await import("./reviewed.js");
    await takeReview(engine.workdir(t.spec), "restore_state", planId, t.spec.name);
    return text(await runStateRestore(t.spec));
  },
);

server.registerTool(
  "status",
  {
    title: "Cluster status",
    description: "Says how a running cluster is right now, only reading: each node (Ready or not, and whether the node guard marked its machine as off), the apps and databases with their ready replicas, and every pod stardust runs that is not well, with why (Pending and its reason, CrashLoopBackOff with the exit code, an image that does not pull). Call it first when the user says something stopped working (a page that does not load, an app that errors), before reading anything else, and after a fix to confirm everything is back. If the Kubernetes API does not answer, it says so: then the control plane machines may be off. Give the cluster by its name (cluster, as inventory lists it) or by specFile. Changes nothing.",
    inputSchema: byName,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (which) => {
    const { spec, dir } = await (await targets()).clusterTarget(which);
    const { clusterStatus } = await import("./status.js");
    return text(await clusterStatus(spec, dir));
  },
);

server.registerTool(
  "drift",
  {
    title: "Drift",
    description: "Says what changed in the provider's account outside stardust since the cluster's last apply or rollout: a firewall rule, a machine size or a load balancer changed in the panel, or a resource deleted by hand. OpenTofu reads every resource of the cluster from the provider and compares; it changes nothing, neither the resources nor the state. Call it when the user asks whether someone touched the cluster, before a plan of a cluster that was not applied from here for a while, or when a plan shows updates or replacements the spec does not explain. Do not call it for the apps or databases inside the cluster (use status). It needs the cluster's tokens and takes as long as a plan. Give the cluster by name (cluster) or by specFile.",
    inputSchema: byName,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (which) => {
    const { dir } = await (await targets()).clusterWithCredentials(which);
    const { checkDrift } = await import("./drift.js");
    return text(await checkDrift(dir));
  },
);

server.registerTool(
  "app_logs",
  {
    title: "Logs of an app",
    description: "Reads the recent logs of an app of a running cluster, live from its pods: every pod's lines merged in time order and labelled by pod, with values that look like secrets hidden as … (passwords, tokens, keys, Authorization headers, passwords in URLs, and the app's own secret values). It also says which pods restarted, how many times and their last exit reason (OOMKilled, Error with its code). app can also be a MySQL, PostgreSQL, Redis or Convex of the platform, or deployer (the stardust deployer that follows the images). Call it when an app fails (500s, CrashLoopBackOff, a deploy that does not become ready, a scheduled command that fails), after status, before guessing at the cause; after restarts, with previous: true for the logs before the crash. Only what the pods still have: a deleted pod, or a cluster that does not answer, has none; logs reads the witness then, and is the one to call when the cluster sends its logs to a witness. Give the cluster by name (cluster) or by specFile. Changes nothing. Never paste secrets to the user even if one slipped through.",
    inputSchema: {
      ...byName,
      app: z.string().describe("An app of the spec, a database, Redis or Convex of its platform, or deployer"),
      lines: z.number().int().min(1).max(5000).optional().describe("Lines per container, from the newest. Default 200 (1000 with since). With errors or grep it counts the matching lines, searched in the last 20,000 lines of each container (or the whole since window)"),
      since: z.string().optional().describe("Only this recent, such as 30s, 15m or 2h"),
      errors: z.boolean().optional().describe("Only the lines that look like errors (ERROR, Exception, FATAL, panic, Traceback, level=error...) and the stack traces under them; heuristic, so read without it when it finds nothing"),
      grep: z.string().optional().describe("Only the lines with this text, case-insensitive"),
      previous: z.boolean().optional().describe("The logs of each container before its last restart, for an app that crashed"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile, cluster, ...options }) => {
    const { spec, dir } = await (await targets()).clusterTarget({ specFile, cluster });
    const { appLogs } = await import("./app-logs.js");
    return text(await appLogs(spec, options, dir));
  },
);

server.registerTool(
  "logs",
  {
    title: "Logs, from wherever they are",
    description: "The one way to read the logs of an app, a MySQL, PostgreSQL, Redis or Convex of the platform (by its name in the spec, such as cache for the Redis named cache) or the deployer, by the cluster's name: it picks where to read them. Live from the pods (as app_logs) when the cluster answers and its pods hold the whole window; from the witness that keeps the cluster's logs (platform.telemetry with logs, as telemetry_logs) when the cluster does not answer, no pod of it is running, a pod started within the window (what the pod before it said is gone from the cluster), or since is longer than 1 hour. The answer starts or ends with which source it used and why, and whether the other may have more: tell the user. Secrets are hidden. Call it when an app fails, after status; with previous: true after restarts; with since: 6h or 2d for what happened earlier. source forces one: live, or witness. Changes nothing. Never paste secrets to the user even if one slipped through.",
    inputSchema: {
      ...byName,
      app: z.string().describe("An app of the spec, a database, Redis or Convex of its platform, or deployer"),
      since: z.string().regex(/^\d{1,5}[smhd]$/).optional().describe("Only this recent: 30s, 15m, 2h, 7d. Longer than 1h reads the witness"),
      lines: z.number().int().min(1).max(5000).optional().describe("Lines per container live (default 200, 1000 with since); at most 1000 in all from the witness"),
      errors: z.boolean().optional().describe("Only the lines that look like errors; heuristic, so read without it when it finds nothing"),
      grep: z.string().optional().describe("Only the lines with this text, case-insensitive"),
      previous: z.boolean().optional().describe("Live only: the logs of each container before its last restart"),
      source: z.enum(["auto", "live", "witness"]).default("auto").describe("auto picks; live or witness forces one"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile, cluster, ...options }) => {
    const t = await (await targets()).clusterTarget({ specFile, cluster });
    const { readLogsAnywhere } = await import("./logs.js");
    const keeps = t.spec.platform?.telemetry?.logs === true;
    const witness = async () => {
      const { w, dir } = await (await targets()).witnessTarget({ specFile: await (await targets()).telemetryWitnessFile(t) });
      return { w, find: await endpointOf(w, dir), password: telemetryPassword };
    };
    return text(await readLogsAnywhere(t.spec, options, { run: (args) => engine.kubectl(t.dir, args), ...(keeps ? { witness } : {}) }));
  },
);

server.registerTool(
  "inventory",
  {
    title: "Inventory",
    description: "Lists everything deployed from this computer (clusters, witnesses, caches), from the list apply keeps in the stardust home, and checks each, only reading: whether it answers (the cluster's API, the witness's HTTPS), whether its provider still has it, what it costs a month, where its spec and its state are, and a total. It also asks each provider whose token this computer has (in the environment, or in the encrypted credentials files with STARDUST_SECRETS_PASSWORD) for what stardust made (by its tags, labels and names) that is in no entry: left over and still billing, such as a test destroyed half way; and it marks the entries whose resources are gone. It never deletes: for each it says what to do (destroy_plan with the spec, or the provider's console). Call it when the user asks what they have running or what it costs, before ending a test to check nothing is left billing, and when a read tool says it does not know a cluster's name. folders adds what was deployed from those folders before the list existed. Takes from a few seconds to a minute.",
    inputSchema: {
      folders: z.array(z.string()).optional().describe("Folders that clusters, witnesses or caches were deployed from (the ones with a .stardust inside), to add what they hold to the list"),
      offline: z.boolean().optional().describe("Do not ask the providers: only the list and whether each answers"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ folders, offline }) => text(await (await import("./inventory/index.js")).inventory({ ...(folders ? { folders } : {}), ...(offline ? { offline } : {}) })),
);

server.registerTool(
  "power_on_plan",
  {
    title: "Power-on plan",
    description: "Says which machines of a running cluster are off in its provider (powered off in the panel, or stopped by the provider) and returns a power-on id. Changes nothing. Call it when status shows a node NOT READY marked by the node guard as off, instead of sending the user to the provider's panel; show what it says and ask before power_on.",
    inputSchema: { specFile: specFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { spec } = await targetAt(specFile);
    const { previewPowerOn } = await import("./power-on.js");
    return text(await previewPowerOn(spec, engine.workdir(spec)));
  },
);

server.registerTool(
  "power_on",
  {
    title: "Power on",
    description: "Turns on the machines power_on_plan found off, with its id, after the user said yes. Each boots from its disk as it was and its node rejoins in a minute or two; nothing is created or deleted. Then call status to confirm.",
    inputSchema: { specFile: specFileArg, powerOnId: z.string().describe("The id returned by power_on_plan") },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ specFile, powerOnId }) => {
    const { spec } = await targetAt(specFile);
    const { powerOn } = await import("./power-on.js");
    return text(await powerOn(spec, engine.workdir(spec), powerOnId));
  },
);

server.registerTool(
  "backups_remove_plan",
  {
    title: "Backups removal plan",
    description: "After a cluster was destroyed: says what removing the DigitalOcean Spaces bucket of its backups would delete (the bucket, how many backups are in it, its key and the saved backup credentials) and returns an id. Deletes nothing; refuses while the cluster is still deployed from this folder. Offer it after destroy when spaces_setup made the bucket and the user wants to stop paying for it; show the whole text and ask before backups_remove.",
    inputSchema: { specFile: specFileArg },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ specFile }) => {
    const { spec } = await targetAt(specFile);
    const { previewBackupsRemove } = await import("./spaces-remove.js");
    return text(await previewBackupsRemove(spec, engine.workdir(spec)));
  },
);

server.registerTool(
  "backups_remove",
  {
    title: "Remove backups",
    description: "Deletes the Spaces bucket of a destroyed cluster's backups, every backup in it and its key, as backups_remove_plan said. Cannot be undone. Only with the id of a backups_remove_plan the user has seen, after they said to delete the backups.",
    inputSchema: { specFile: specFileArg, removalId: z.string().describe("The id returned by backups_remove_plan") },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ specFile, removalId }) => {
    const { spec } = await targetAt(specFile);
    const { removeBackups } = await import("./spaces-remove.js");
    return text(await removeBackups(spec, engine.workdir(spec), removalId));
  },
);

server.registerTool(
  "destroy_plan",
  {
    title: "Destroy plan",
    description: "Says what destroying a cluster deployed from here would delete (machines, load balancers, firewalls, and its disks with their data) and returns a destroy id. Deletes nothing. For a standby or a pair with traffic: cloudflare it also says what destroy changes in Cloudflare first: each domain goes only to the other cluster while it answers, or its Cloudflare load balancer is deleted when no cluster is left, and then the domain has no address until the user points it somewhere else (say so plainly). That needs the Cloudflare credentials of the spec; without them it fails and nothing is changed. Show the whole text to the user before asking whether to destroy.",
    inputSchema: { cluster: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/).describe("Cluster name, as in the spec") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ cluster }) => {
    const { previewDestroy } = await import("./destroy-plan.js");
    const dir = engine.workdir({ name: cluster } as Spec);
    const applied = await engine.loadApplied(dir);
    if (applied) await loadCredentials(applied);
    return text((await previewDestroy(dir)).text);
  },
);

server.registerTool(
  "destroy",
  {
    title: "Destroy",
    description: "Deletes a whole cluster: every machine, load balancer and firewall, and every app in it stops. With Cloudflare in front (traffic: cloudflare), it first does the Cloudflare changes destroy_plan listed. Cannot be undone. Only call this with the id of a destroy_plan the user has seen, after they explicitly said to destroy that cluster, and with the choice they made for its disks.",
    inputSchema: {
      cluster: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/).describe("Cluster name, as in the spec"),
      destroyId: z.string().describe("The id returned by destroy_plan"),
      volumes: z.enum(["keep", "delete"]).optional().describe("Only when destroy_plan listed disks, or could not list them: what the user chose. keep leaves them, still charged; delete removes them and their data."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ cluster, destroyId, volumes }) => {
    const { destroyReviewed } = await import("./destroy-plan.js");
    const dir = engine.workdir({ name: cluster } as Spec);
    const applied = await engine.loadApplied(dir);
    if (applied) await loadCredentials(applied);
    return text(await destroyReviewed(dir, destroyId, volumes));
  },
);

const rolloutOptions = {
  surge: z.boolean().default(true).describe("Add a temporary node while resizing a pool so capacity never drops"),
  allowControlPlaneOutage: z.boolean().default(false).describe("Allow resizing a single control plane node; the Kubernetes API is offline while it reboots. Only set this when the user accepted it."),
};

async function rolloutFor(specText: string, opts: { surge: boolean; allowControlPlaneOutage: boolean }) {
  const given = parseSpec(specText);
  const f = findings(given);
  if (f.hasErrors) throw new Error(f.report);
  await loadCredentials(given);
  // The spec comes as text: the other of its pair, and the cache it names, are read from the server's folder, where
  // its clusters are deployed from.
  return prepareRollout(given, process.cwd(), opts);
}

server.registerTool(
  "rollout_plan",
  {
    title: "Rollout (preview)",
    description: "Plans how to move a running cluster to a new spec while keeping it online: nodes are added first, resized one at a time after being drained, and drained before removal. Returns the ordered steps and a rollout id, or the reasons the change cannot be made online. Changes nothing.",
    inputSchema: { spec: specArg, ...rolloutOptions },
    annotations: readOnly,
  },
  async ({ spec, surge, allowControlPlaneOutage }) => {
    const { rollout, cache } = await rolloutFor(spec, { surge, allowControlPlaneOutage });
    // What the cache changes for the nodes is not a step of the rollout: said with it.
    const shown = [formatRollout(rollout), ...(cache ? [cache] : [])].join("\n");
    return rollout.blockers.length ? fail(new Error(shown)) : text(shown);
  },
);

server.registerTool(
  "rollout_run",
  {
    title: "Rollout (run)",
    description: "Runs a rollout: creates, resizes and deletes real machines, one node at a time. Takes several minutes per node. Only call this after the user has seen the steps from rollout_plan and approved that rollout id. Stops without changing anything if a workload has a single replica, unless allowDisruption is set.",
    inputSchema: {
      spec: specArg,
      rolloutId: z.string().describe("The id returned by rollout_plan"),
      ...rolloutOptions,
      allowDisruption: z.boolean().default(false).describe("Proceed even if single-replica workloads will be briefly offline. Only set this when the user accepted it."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  async ({ spec, rolloutId, surge, allowControlPlaneOutage, allowDisruption }) => {
    const { target, dir, rollout } = await rolloutFor(spec, { surge, allowControlPlaneOutage });
    if (rollout.blockers.length) return fail(new Error(formatRollout(rollout)));
    if (rollout.id !== rolloutId) return fail(new Error(`Rollout id mismatch: the current rollout is ${rollout.id}. Show it to the user again with rollout_plan.`));
    const log: string[] = [];
    await executeRollout(target, dir, rolloutId, (m) => log.push(m), { surge, allowControlPlaneOutage, allowDisruption });
    return text([...log, "Rollout complete."].join("\n"));
  },
);


const accessFileArg = z.string().optional().describe("Path of stardust-access.yaml, at the root of the repository the gateway serves. Default: stardust-access.yaml in the current folder");

server.registerTool(
  "access_list",
  {
    title: "Who may use the gateway",
    description: "Lists the people who have a token for the stardust gateway (docs/remote-access.md): their role on each cluster and until when the token works; never the tokens. It also says on which clusters a second person must apply. Reads only stardust-access.yaml. Call it before access_grant or access_revoke, or when the user asks who has access.",
    inputSchema: { accessFile: accessFileArg },
    annotations: readOnly,
  },
  async ({ accessFile }) => {
    const { ACCESS_FILE, listAccess } = await import("./access.js");
    return text(await listAccess(accessFile ?? ACCESS_FILE));
  },
);

server.registerTool(
  "access_grant",
  {
    title: "Give someone a gateway token",
    description: "Gives a person a token for the stardust gateway, with a role per cluster: viewer (plans, backups list, telemetry, reads only), deployer (also app_logs, apps_apply and database_backup) or operator (also platform_apply, database_restore and monitor_apply). Creating or deleting machines, failover, credentials and the witness never go through the gateway. Writes the grant (a hash, never the token) to stardust-access.yaml and opens a page on this computer that shows the token once, for the user to hand over privately; the token never passes through the chat. Ask the user the person's name, the roles and how many days it should last before calling. Then tell them to commit and push stardust-access.yaml: the gateway reads it from its branch. To change someone's roles, access_revoke and grant again.",
    inputSchema: {
      accessFile: accessFileArg,
      name: z.string().describe("Who the token is for, such as ana or ana@example.com"),
      roles: z.record(z.string(), z.enum(["viewer", "deployer", "operator"])).describe("The role on each cluster (or witness) by its name, such as { shop-test: deployer, shop-prod: viewer }; * for every one"),
      days: z.number().int().min(1).max(366).optional().describe("How long the token works. Default: 90"),
      gateway: z.string().optional().describe("The address of the gateway, such as https://stardust.example.com/mcp, to show the command that adds it"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ accessFile, name, roles, days, gateway }) => {
    const { ACCESS_FILE, grantAccess, revokeAccess, describeGrant } = await import("./access.js");
    const { startTokenPage } = await import("./access-page.js");
    const file = accessFile ?? ACCESS_FILE;
    const { token, grant } = await grantAccess(file, { name, roles, ...(days ? { days } : {}) });
    const after = `Granted in ${file}: ${describeGrant(grant)}. The page works only on this computer, for 10 minutes. Tell the user to commit and push ${file}: the token works once the gateway reads it from its branch.`;
    return text(await offerPage(await startTokenPage(name, token, gateway ?? "https://<gateway>/mcp"), `see the token of '${name}'`, after, {
      why: "It is shown there once and never passes through the chat.",
      declined: async () => `The user did not open the page, so the token was never seen: ${await revokeAccess(file, name)}`,
    }));
  },
);

server.registerTool(
  "access_revoke",
  {
    title: "Take a gateway token away",
    description: "Takes away a person's token for the stardust gateway: removes their grant from stardust-access.yaml. It stops working once the gateway reads the branch with that change, so tell the user to commit and push it right away. Use it when someone leaves, a token may have leaked, or to change someone's roles (then access_grant again).",
    inputSchema: { accessFile: accessFileArg, name: z.string().describe("Whose token, as access_list shows it") },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  async ({ accessFile, name }) => {
    const { ACCESS_FILE, revokeAccess } = await import("./access.js");
    return text(await revokeAccess(accessFile ?? ACCESS_FILE, name));
  },
);

server.registerTool(
  "access_second_person",
  {
    title: "Ask for a second person to apply",
    description: "Turns on (or off, with on: false) that on a cluster the one who applies a plan through the stardust gateway (apps_apply, platform_apply, database_restore, monitor_apply) must be someone else than who made the plan: one person plans, another reviews and applies with the same id. Writes it to stardust-access.yaml (secondPerson). Use it when the user wants production changes reviewed by two people; * turns it on for every cluster. It changes nothing on the owner's computer, where plan and apply stay one person's. Then tell the user to commit and push stardust-access.yaml.",
    inputSchema: {
      accessFile: accessFileArg,
      cluster: z.string().describe("The cluster name, such as shop-prod, or * for every cluster"),
      on: z.boolean().optional().describe("false to turn it off. Default: true"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ accessFile, cluster, on }) => {
    const { ACCESS_FILE, setSecondPerson } = await import("./access.js");
    return text(await setSecondPerson(accessFile ?? ACCESS_FILE, cluster, on !== false));
  },
);
