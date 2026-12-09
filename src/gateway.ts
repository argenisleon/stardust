import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ACCESS_FILE, describeGrant, describeSecondPerson, needsSecondPerson, offeredTools, parseAccessFile, readAccessFile, refusal, roleOn, verifyToken, type AccessFile, type Grant } from "./access.js";
import { clientAddress, dropMachineCredentials, FailureLimit, PlanStore } from "./gateway-guards.js";
import { buildServer } from "./mcp-tools.js";
import { parseSpec, SpecError, type Spec } from "./spec.js";

/**
 * The MCP server over HTTP, for people who do not have the cluster's credentials (docs/remote-access.md).
 *
 * It runs in a checkout of the repository of the specs, on a machine that has the credentials (as a
 * deploy workflow does). Each request carries a token of stardust-access.yaml; the person is offered
 * only the tools their role reaches, and each call is checked again against the role they have on the
 * cluster it is about. Paths are paths inside the repository. The gateway follows a branch: it deploys
 * what is merged there, and never writes to the repository's files (the plans it gave are kept in its
 * .stardust, which is not committed). Calls run one at a time, since the tools load each cluster's
 * credentials into the process. Each call, and each wrong token, is logged as a line of JSON.
 */

export interface GatewayOptions {
  /** The checkout of the repository; the process must run in it (the tools keep each cluster's folder there). */
  root: string;
  /** The branch to follow: fetched and checked out before calls. Without it, the checkout is used as it is. */
  branch?: string;
  /** The grants, from the root. Default: stardust-access.yaml. */
  accessFile?: string;
  /** Where the plans made through the gateway are kept. Default: .stardust/gateway-plans.json in the root. */
  plansFile?: string;
  /**
   * Minutes the gateway keeps working without reading the branch. After them it refuses every request,
   * since a token revoked in the branch would still work. Default: 5.
   */
  maxStaleMinutes?: number;
  log?: (line: string) => void;
  now?: () => Date;
  git?: (args: string[]) => Promise<string>;
}

type Result = CallToolResult;
type Args = Record<string, unknown>;
type Call = (a: Args) => Promise<Result>;
const textResult = (t: string, isError = false): Result => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });
/** The arguments of a call for the log: a spec given as text is long, and only its size says something. */
const shortArgs = (args: Args) => Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "string" && v.length > 200 ? `<${v.length} characters>` : v]));
const textOf = (r: Result): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

/** The arguments that are paths of specs. */
const PATH_ARGS = ["specFile", "otherSpecFile", "like"];
/** The arguments that name a cluster or a witness of the inventory (inventory/targets.ts), and the tools whose `cluster` is something else. */
const NAME_ARGS = ["cluster", "witness"];
const NAMED_TOOLS = new Set(["apply", "activate", "destroy_plan", "destroy", "access_second_person"]);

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

/** What a call was about, for its line in the log. */
interface Seen { targets: string[]; plannedBy?: string }

/** Who calls: their grant, and the access file it was read from (for the clusters that ask for a second person). */
interface Caller { grant: Grant; policy: AccessFile }

const unauthorized = (why: string) => new Response(JSON.stringify({ error: why }), { status: 401, headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="stardust"' } });
const unavailable = (why: string) => new Response(JSON.stringify({ error: why }), { status: 503, headers: { "content-type": "application/json", "retry-after": "30" } });
const tooMany = (wait: number) =>
  new Response(JSON.stringify({ error: `Too many requests with a token that is not valid. Try again in ${wait} seconds.` }), { status: 429, headers: { "content-type": "application/json", "retry-after": String(wait) } });

/** The id of a token, to log a wrong one without its secret part. */
const tokenId = (token: string): string => /^sdt_([0-9a-f]{12})_/.exec(token)?.[1] ?? "malformed";

/** Why the one who made a plan may not apply it: the cluster asks for a second person. */
function secondPersonRefusal(c: Caller, by: string, id: string, targets: string[]): string | undefined {
  const strict = targets.find((t) => needsSecondPerson(c.policy, t));
  if (!strict || by !== c.grant.name) return undefined;
  return `On '${strict}' a second person applies: ${by} made this plan, so someone else with the role to apply it does, with the same id ${id}, within 15 minutes of the plan. Send them the plan.`;
}

/** The branch could not be read for too long: the gateway refuses until it can. */
class StaleBranch extends Error {}

export function createGateway(o: GatewayOptions): { handle: (req: Request, peer?: string) => Promise<Response> } {
  const accessFile = path.join(o.root, o.accessFile ?? ACCESS_FILE);
  const log = o.log ?? ((line: string) => console.log(line));
  const now = o.now ?? (() => new Date());
  const git = o.git ?? runGit(o.root);
  /** The plans made through the gateway: id → who made it, and the tool that takes it. */
  const plans = new PlanStore(o.plansFile ?? path.join(o.root, ".stardust", "gateway-plans.json"), () => now().getTime());
  const failures = new FailureLimit(() => now().getTime());
  /** What was said on stderr before a call: said again only when it changes, not on every call. */
  const noted = new Set<string>();
  const once = (note: string | undefined) => {
    if (note && !noted.has(note)) {
      noted.add(note);
      console.error(note);
    }
  };
  let queue: Promise<unknown> = Promise.resolve();
  /** When the branch was last read from the remote. */
  let fetched = 0;
  const maxStaleMs = (o.maxStaleMinutes ?? 5) * 60_000;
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
    if (!o.branch || now().getTime() - fetched < 15_000) return;
    fetching ??= git(["fetch", "--quiet", "origin", o.branch])
      .then(() => void (fetched = now().getTime()))
      .finally(() => (fetching = undefined));
    await fetching;
  }

  /**
   * The branch as fetched now or, if the remote cannot be reached, as fetched before; but not when that
   * was too long ago: then the gateway fails closed, since a revoked token would still work.
   */
  async function fresh(): Promise<void> {
    await fetchBranch().catch((err: unknown) => console.error(`Could not fetch ${o.branch}: ${(err as Error).message}.`));
    const stale = now().getTime() - fetched;
    if (stale > maxStaleMs) throw new StaleBranch(`The gateway has not been able to read the branch ${o.branch} ${fetched ? `for ${Math.round(stale / 60_000)} minutes` : "since it started"}, so it cannot know who was revoked: it refuses every request until it can. Try again later, or tell the owner of the gateway.`);
  }

  /** Before a call: the files of the branch as last fetched. */
  async function sync(): Promise<void> {
    if (o.branch) {
      await fresh();
      await git(["reset", "--quiet", "--hard", `origin/${o.branch}`]);
    }
    commit = await git(["rev-parse", "--short", "HEAD"]).catch(() => "");
  }

  /**
   * The access file as the branch has it now, so a token revoked there stops working at the next request,
   * even while a long call keeps the files of the checkout from being updated. If the remote cannot be
   * reached, the last fetched one, for a few minutes (fresh).
   */
  async function access(): Promise<AccessFile> {
    if (!o.branch) return readAccessFile(accessFile);
    await fresh();
    const rel = path.relative(o.root, accessFile).split(path.sep).join("/");
    const text = await git(["show", `origin/${o.branch}:${rel}`]).catch(() => "");
    return parseAccessFile(text, rel);
  }

  /** Before a call that reaches a cluster: its credentials and, on a machine that did not create it, its access (docs/ci.md). */
  async function prepare(spec: Spec): Promise<void> {
    const { credentialsFromInfisical } = await import("./infisical.js");
    once(await credentialsFromInfisical(process.env, process.cwd(), undefined, spec.credentials?.infisical));
    once(dropMachineCredentials(process.env));
    const { restoreAccess } = await import("./ci.js");
    const { workdir } = await import("./engine.js");
    once(await restoreAccess(spec, workdir(spec)));
  }

  /** The paths of the call inside the repository, and the clusters or witnesses they are about. */
  async function resolveTargets(tool: string, args: Args, seen: Seen) {
    const mapped = { ...args };
    const specs: Spec[] = [];
    // A name would be looked up in this machine's inventory, past the roles: through the gateway, a path of the repository.
    const named = NAME_ARGS.find((k) => typeof args[k] === "string" && !NAMED_TOOLS.has(tool));
    if (named) throw new SpecError(`Through the gateway give specFile, a path in the repository (gateway_info lists them), not ${named}.`);
    for (const k of PATH_ARGS.filter((k) => typeof args[k] === "string")) {
      mapped[k] = inRepository(o.root, args[k] as string);
      const t = await targetOf(mapped[k] as string);
      seen.targets.push(t.name);
      if (t.spec) specs.push(t.spec);
    }
    return { mapped, specs };
  }

  /**
   * Why the plan id of an apply is not one this gateway gave for that tool, or why its maker may not
   * apply it. It notes who made it otherwise.
   */
  async function checkPlan(c: Caller, tool: string, args: Args, seen: Seen): Promise<string | undefined> {
    if (typeof args.planId !== "string") return undefined;
    const planned = await plans.get(args.planId);
    if (planned?.tool !== tool) return `The id ${args.planId} was not given by a plan made through this gateway for ${tool}. Call the matching _plan tool here, show it to the user, and use the id it returns.`;
    seen.plannedBy = planned.by;
    return secondPersonRefusal(c, planned.by, args.planId, seen.targets);
  }

  /** What the tool answered; the plan ids it gave are kept for their apply. */
  async function afterCall(grant: Grant, args: Args, result: Result): Promise<Result> {
    if (result.isError) return /not deployed from here/.test(textOf(result)) ? textResult(`${textOf(result)}\nThrough the gateway this means its machine has no access to the cluster: the owner gives it one (docs/remote-access.md).`, true) : result;
    const made = planIds(textOf(result)).map((p) => ({ ...p, by: grant.name }));
    await plans.update(made, typeof args.planId === "string" ? args.planId : undefined);
    return result;
  }

  async function guarded(c: Caller, tool: string, args: Args, call: Call, seen: Seen): Promise<Result> {
    await sync();
    const { mapped, specs } = await resolveTargets(tool, args, seen);
    const refused = refusal(c.grant, tool, seen.targets) ?? (await checkPlan(c, tool, args, seen));
    if (refused) return textResult(refused, true);
    for (const spec of specs) await prepare(spec);
    return afterCall(c.grant, args, await call(mapped));
  }

  /** Every call, refused or not, leaves a line: who, what, on which cluster, and how it ended. */
  function logCall(grant: Grant, tool: string, args: Args, seen: Seen, result: Result): Result {
    const error = result.isError ? { error: textOf(result).slice(0, 500) } : {};
    log(JSON.stringify({ at: now().toISOString(), who: grant.name, token: grant.id, tool, targets: seen.targets, args: shortArgs(args), ...(seen.plannedBy ? { plannedBy: seen.plannedBy } : {}), commit, ok: !result.isError, ...error }));
    return result;
  }

  async function around(c: Caller, tool: string, args: Args, call: Call): Promise<Result> {
    const seen: Seen = { targets: [] };
    const result = await serial(() => guarded(c, tool, args, call, seen)).catch((err: unknown) => textResult((err as Error).message, true));
    return logCall(c.grant, tool, args, seen, result);
  }

  async function info(c: Caller): Promise<Result> {
    await sync();
    const specs = await specsIn(o.root);
    const lines = specs.map((s) => `- ${s.file}: ${s.name} (${roleOn(c.grant, s.name) ?? "no role"}${needsSecondPerson(c.policy, s.name) ? ", a second person applies" : ""})`);
    const second = describeSecondPerson(c.policy);
    return textResult([describeGrant(c.grant, now()), `Repository: ${o.branch ? `branch ${o.branch}, ` : ""}commit ${commit || "unknown"}.`, "Specs:", ...(lines.length ? lines : ["- none found"]), ...(second ? [second] : [])].join("\n"));
  }

  const instructions = (grant: Grant) =>
    `This is a stardust gateway, for ${grant.name}. Paths (specFile, otherSpecFile, like) are paths inside the repository of the specs${o.branch ? `, at the branch ${o.branch}` : ""}, such as prod/stardust.yaml: call gateway_info first, for the specs there and your role on each. The gateway deploys only what is in that branch: to change a spec or a secret variable, the change goes through a pull request. Creating or deleting machines, failover, credentials and the witness are done only on the owner's computer.`;

  function serverFor(c: Caller) {
    const offered = offeredTools(c.grant);
    const server = buildServer({ only: (t) => offered.has(t), around: (t, a, call) => around(c, t, a, call), instructions: instructions(c.grant) });
    server.registerTool(
      "gateway_info",
      {
        title: "Gateway: who you are and what is here",
        description: "Says whose token this is, its roles and until when it works, the branch and commit the gateway follows, the specs of the repository with your role on each (the paths to pass as specFile), and on which clusters a second person must apply a plan. Call it first.",
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async () => {
        const result = await serial(() => info(c)).catch((err: unknown) => textResult((err as Error).message, true));
        return logCall(c.grant, "gateway_info", {}, { targets: [] }, result);
      },
    );
    return server;
  }

  /** The caller of a request; after too many wrong tokens from one address, that address waits. */
  async function authorize(req: Request, peer: string | undefined): Promise<Response | Caller> {
    const token = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) return unauthorized("A token is needed: Authorization: Bearer sdt_…");
    const address = clientAddress(req, peer);
    const wait = failures.waitFor(address);
    if (wait) return tooMany(wait);
    const policy = await access().catch((err: unknown) => {
      if (!(err instanceof StaleBranch)) throw err;
      log(JSON.stringify({ at: now().toISOString(), address, token: tokenId(token), ok: false, error: "branch not read" }));
      return err;
    });
    if (policy instanceof StaleBranch) return unavailable(policy.message);
    const grant = verifyToken(policy.grants, token, now());
    if (grant) return { grant, policy };
    failures.fail(address);
    log(JSON.stringify({ at: now().toISOString(), address, token: tokenId(token), ok: false, error: "token not valid" }));
    return unauthorized("This token is not valid, was revoked, or has expired. Ask the owner of the cluster for a new one.");
  }

  /** `peer` is the address the request came from, as the server saw it. */
  async function handle(req: Request, peer?: string): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return new Response("ok\n");
    if (url.pathname !== "/mcp") return new Response("not found\n", { status: 404 });
    const caller = await authorize(req, peer);
    if (caller instanceof Response) return caller;
    const server = serverFor(caller);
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
  const dropped = dropMachineCredentials(process.env);
  if (dropped) console.error(dropped);
  const host = o.host ?? "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) console.error(`Warning: listening on ${host}. Tokens travel in each request: serve it behind HTTPS (a proxy such as Caddy), never plain HTTP over the internet.`);
  if (o.branch) await runGit(o.root)(["rev-parse", "--git-dir"]).catch(() => {
    throw new SpecError(`${o.root} is not a git checkout, so the gateway cannot follow the branch ${o.branch}.`);
  });
  const gateway = createGateway(o);
  const server = Bun.serve({ hostname: host, port: o.port ?? 8787, fetch: (req, srv) => gateway.handle(req, srv.requestIP(req)?.address) });
  return `stardust gateway on http://${host}:${server.port}/mcp, from ${o.root}${o.branch ? ` (branch ${o.branch})` : ""}, grants in ${o.accessFile ?? ACCESS_FILE}.`;
}
