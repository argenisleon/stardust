import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ACCESS_FILE, describeGrant, offeredTools, parseAccess, readAccess, refusal, roleOn, verifyToken, type Grant } from "./access.js";
import { buildServer } from "./mcp-tools.js";
import { parseSpec, SpecError, type Spec } from "./spec.js";

/**
 * The MCP server over HTTP, for people who do not have the cluster's credentials (docs/acceso-remoto.md).
 *
 * It runs in a checkout of the repository of the specs, on a machine that has the credentials (as a
 * deploy workflow does). Each request carries a token of stardust-access.yaml; the person is offered
 * only the tools their role reaches, and each call is checked again against the role they have on the
 * cluster it is about. Paths are paths inside the repository. The gateway follows a branch: it deploys
 * what is merged there, and never writes to the repository. Calls run one at a time, since the tools
 * load each cluster's credentials into the process. Each call is logged as a line of JSON.
 */

export interface GatewayOptions {
  /** The checkout of the repository; the process must run in it (the tools keep each cluster's folder there). */
  root: string;
  /** The branch to follow: fetched and checked out before calls. Without it, the checkout is used as it is. */
  branch?: string;
  /** The grants, from the root. Default: stardust-access.yaml. */
  accessFile?: string;
  log?: (line: string) => void;
  now?: () => Date;
  git?: (args: string[]) => Promise<string>;
}

type Result = CallToolResult;
const textResult = (t: string, isError = false): Result => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });
/** The arguments of a call for the log: a spec given as text is long, and only its size says something. */
const shortArgs = (args: Record<string, unknown>) => Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "string" && v.length > 200 ? `<${v.length} characters>` : v]));
const said = (r: Result): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

/** The arguments that are paths of specs. */
const PATH_ARGS = ["specFile", "otherSpecFile", "like"];

/** A path the caller gave, inside the repository; anything that leaves it is refused. */
export function inRepository(root: string, given: string): string {
  if (path.isAbsolute(given) || /^[a-z]:/i.test(given)) throw new SpecError(`'${given}' is not a path inside the repository: give it from its root, such as prod/stardust.yaml.`);
  const full = path.resolve(root, given);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.split(path.sep).includes(".git")) throw new SpecError(`'${given}' is not a path inside the repository.`);
  return full;
}

/** The cluster or witness a spec file is about. */
async function targetOf(file: string): Promise<{ name: string; spec?: Spec }> {
  const text = await readFile(file, "utf8").catch(() => {
    throw new SpecError(`${path.basename(file)} is not in the repository at this commit.`);
  });
  if (/^witness:/m.test(text)) return { name: (await import("./witness/spec.js")).parseWitness(text).name };
  const spec = parseSpec(text);
  return { name: spec.name, spec };
}

/** The ids a _plan tool printed, with the tool that takes each: "To do it, call X with the id Y". */
const planIds = (t: string): { tool: string; id: string }[] => [...t.matchAll(/call (\w+) with the id ([\w-]+)/g)].map((m) => ({ tool: m[1]!, id: m[2]! }));

const SKIP = new Set([".git", ".stardust", "node_modules", ".terraform"]);

/** The specs of the repository, for gateway_info: path, and the cluster or witness it is about. */
async function specsIn(root: string, dir = root, depth = 0): Promise<{ file: string; name: string }[]> {
  if (depth > 4) return [];
  const found: { file: string; name: string }[] = [];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && !SKIP.has(e.name)) found.push(...(await specsIn(root, full, depth + 1)));
    if (!e.isFile() || !/\.ya?ml$/.test(e.name) || e.name === ACCESS_FILE) continue;
    const t = await targetOf(full).catch(() => undefined);
    if (t) found.push({ file: path.relative(root, full).split(path.sep).join("/"), name: t.name });
  }
  return found;
}

const runGit = (root: string) => (args: string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile("git", args, { cwd: root }, (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout.trim())));
  });

export function createGateway(o: GatewayOptions): { handle: (req: Request) => Promise<Response> } {
  const accessFile = path.join(o.root, o.accessFile ?? ACCESS_FILE);
  const log = o.log ?? ((line: string) => console.log(line));
  const now = o.now ?? (() => new Date());
  const git = o.git ?? runGit(o.root);
  /** The plans made through the gateway: id → who made it, and the tool that takes it. */
  const plans = new Map<string, { by: string; tool: string }>();
  let queue: Promise<unknown> = Promise.resolve();
  let fetched = 0;
  let fetching: Promise<void> | undefined;
  let commit = "";

  /** One call at a time: each loads the credentials of its cluster into the process. */
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const run = queue.then(f, f);
    queue = run.catch(() => undefined);
    return run;
  };

  /** The branch as the remote has it, at most every 15 seconds. It never touches the files, so it may run during a call. */
  async function fetchBranch(): Promise<void> {
    if (!o.branch || Date.now() - fetched < 15_000) return;
    fetching ??= git(["fetch", "--quiet", "origin", o.branch])
      .then(() => void (fetched = Date.now()))
      .finally(() => (fetching = undefined));
    await fetching;
  }

  /** Before a call: the files of the branch as last fetched (if the remote cannot be reached now, as fetched before). */
  async function sync(): Promise<void> {
    if (o.branch) {
      await fetchBranch().catch((err: unknown) => console.error(`Could not fetch ${o.branch}: ${(err as Error).message}. Using the commit fetched before.`));
      await git(["reset", "--quiet", "--hard", `origin/${o.branch}`]);
    }
    commit = await git(["rev-parse", "--short", "HEAD"]).catch(() => "");
  }

  /**
   * The grants as the branch has them now, so a token revoked there stops working at the next request,
   * even while a long call keeps the files of the checkout from being updated. If the remote cannot be
   * reached, the last fetched ones.
   */
  async function grants(): Promise<Grant[]> {
    if (!o.branch) return readAccess(accessFile);
    await fetchBranch().catch((err: unknown) => console.error(`Could not fetch ${o.branch}: ${(err as Error).message}. Using the grants fetched before.`));
    const rel = path.relative(o.root, accessFile).split(path.sep).join("/");
    const text = await git(["show", `origin/${o.branch}:${rel}`]).catch(() => "");
    return parseAccess(text, rel);
  }

  /** Before a call that reaches a cluster: its credentials and, on a machine that did not create it, its access (docs/ci.md). */
  async function prepare(spec: Spec): Promise<void> {
    const { takeInfisicalCredentials } = await import("./infisical.js");
    await takeInfisicalCredentials(spec.credentials?.infisical);
    const { restoreAccess } = await import("./ci.js");
    const { workdir } = await import("./engine.js");
    const note = await restoreAccess(spec, workdir(spec));
    if (note) console.error(note);
  }

  /** What a call was about, for its line in the log. */
  interface Seen { targets: string[]; plannedBy?: string }

  /** The paths of the call inside the repository, and the clusters or witnesses they are about. */
  async function resolveTargets(args: Record<string, unknown>, seen: Seen) {
    const mapped = { ...args };
    const specs: Spec[] = [];
    for (const k of PATH_ARGS.filter((k) => typeof args[k] === "string")) {
      mapped[k] = inRepository(o.root, args[k] as string);
      const t = await targetOf(mapped[k] as string);
      seen.targets.push(t.name);
      if (t.spec) specs.push(t.spec);
    }
    return { mapped, specs };
  }

  /** Why the plan id of an apply is not one this gateway gave for that tool; it notes who made it otherwise. */
  function checkPlan(tool: string, args: Record<string, unknown>, seen: Seen): string | undefined {
    if (typeof args.planId !== "string") return undefined;
    const planned = plans.get(args.planId);
    if (planned?.tool !== tool) return `The id ${args.planId} was not given by a plan made through this gateway for ${tool}. Call the matching _plan tool here, show it to the user, and use the id it returns.`;
    seen.plannedBy = planned.by;
    return undefined;
  }

  /** What the tool answered; the plan ids it gave are kept for their apply. */
  function afterCall(grant: Grant, args: Record<string, unknown>, result: Result): Result {
    if (result.isError) return /not deployed from here/.test(said(result)) ? textResult(`${said(result)}\nThrough the gateway this means its machine has no access to the cluster: the owner gives it one (docs/acceso-remoto.md).`, true) : result;
    for (const p of planIds(said(result))) plans.set(p.id, { by: grant.name, tool: p.tool });
    if (typeof args.planId === "string") plans.delete(args.planId);
    return result;
  }

  async function guarded(grant: Grant, tool: string, args: Record<string, unknown>, call: (a: Record<string, unknown>) => Promise<Result>, seen: Seen): Promise<Result> {
    await sync();
    const { mapped, specs } = await resolveTargets(args, seen);
    const refused = refusal(grant, tool, seen.targets) ?? checkPlan(tool, args, seen);
    if (refused) return textResult(refused, true);
    for (const spec of specs) await prepare(spec);
    return afterCall(grant, args, await call(mapped));
  }

  /** Every call, refused or not, leaves a line: who, what, on which cluster, and how it ended. */
  async function around(grant: Grant, tool: string, args: Record<string, unknown>, call: (a: Record<string, unknown>) => Promise<Result>): Promise<Result> {
    const seen: Seen = { targets: [] };
    const result = await serial(() => guarded(grant, tool, args, call, seen)).catch((err: unknown) => textResult((err as Error).message, true));
    const error = result.isError ? { error: said(result).slice(0, 500) } : {};
    log(JSON.stringify({ at: now().toISOString(), who: grant.name, token: grant.id, tool, targets: seen.targets, args: shortArgs(args), ...(seen.plannedBy ? { plannedBy: seen.plannedBy } : {}), commit, ok: !result.isError, ...error }));
    return result;
  }

  const instructions = (grant: Grant) =>
    `This is a stardust gateway, for ${grant.name}. Paths (specFile, otherSpecFile, like) are paths inside the repository of the specs${o.branch ? `, at the branch ${o.branch}` : ""}, such as prod/stardust.yaml: call gateway_info first, for the specs there and your role on each. The gateway deploys only what is in that branch: to change a spec or a secret variable, the change goes through a pull request. Creating or deleting machines, failover, credentials and the witness are done only on the owner's computer.`;

  function serverFor(grant: Grant) {
    const offered = offeredTools(grant);
    const server = buildServer({ only: (t) => offered.has(t), around: (t, a, call) => around(grant, t, a, call), instructions: instructions(grant) });
    server.registerTool(
      "gateway_info",
      {
        title: "Gateway: who you are and what is here",
        description: "Says whose token this is, its roles and until when it works, the branch and commit the gateway follows, and the specs of the repository with your role on each: the paths to pass as specFile. Call it first.",
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async () =>
        serial(async () => {
          await sync();
          const specs = await specsIn(o.root);
          const lines = specs.map((s) => `- ${s.file}: ${s.name} (${roleOn(grant, s.name) ?? "no role"})`);
          return textResult([describeGrant(grant, now()), `Repository: ${o.branch ? `branch ${o.branch}, ` : ""}commit ${commit || "unknown"}.`, "Specs:", ...(lines.length ? lines : ["- none found"])].join("\n"));
        }).catch((err: unknown) => textResult((err as Error).message, true)),
    );
    return server;
  }

  const unauthorized = (why: string) => new Response(JSON.stringify({ error: why }), { status: 401, headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="stardust"' } });

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return new Response("ok\n");
    if (url.pathname !== "/mcp") return new Response("not found\n", { status: 404 });
    const token = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) return unauthorized("A token is needed: Authorization: Bearer sdt_…");
    const grant = verifyToken(await grants(), token, now());
    if (!grant) return unauthorized("This token is not valid, was revoked, or has expired. Ask the owner of the cluster for a new one.");
    const server = serverFor(grant);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      void server.close();
    }
  }

  return { handle };
}

/** Serves the gateway from the checkout in `root` until the process ends. */
export async function startGateway(o: GatewayOptions & { host?: string; port?: number }): Promise<string> {
  process.chdir(o.root);
  const host = o.host ?? "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) console.error(`Warning: listening on ${host}. Tokens travel in each request: serve it behind HTTPS (a proxy such as Caddy), never plain HTTP over the internet.`);
  if (o.branch) await runGit(o.root)(["rev-parse", "--git-dir"]).catch(() => {
    throw new SpecError(`${o.root} is not a git checkout, so the gateway cannot follow the branch ${o.branch}.`);
  });
  const gateway = createGateway(o);
  const server = Bun.serve({ hostname: host, port: o.port ?? 8787, fetch: (req) => gateway.handle(req) });
  return `stardust gateway on http://${host}:${server.port}/mcp, from ${o.root}${o.branch ? ` (branch ${o.branch})` : ""}, grants in ${o.accessFile ?? ACCESS_FILE}.`;
}
