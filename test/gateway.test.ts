import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { grantAccess, offeredTools, parseAccess, readAccess, refusal, revokeAccess, TOOL_ACCESS, verifyToken } from "../src/access.js";
import { DEPLOY_CREDENTIAL } from "../src/autoscaler.js";
import { createGateway, inRepository } from "../src/gateway.js";
import { dropMachineCredentials } from "../src/gateway-guards.js";
import { toolNames } from "../src/mcp-tools.js";
import { tempDir } from "./tmp.js";

const NOW = new Date("2026-12-07T12:00:00Z");

test("every MCP tool says whether the gateway offers it, and to which role", () => {
  const names = toolNames();
  assert.deepEqual(names.filter((n) => !(n in TOOL_ACCESS)), [], "a new tool must be put in TOOL_ACCESS (access.ts)");
  assert.deepEqual(Object.keys(TOOL_ACCESS).filter((n) => !names.includes(n)), [], "TOOL_ACCESS names no tool that is gone");
  for (const t of ["apply", "destroy", "failover", "credentials", "rollout_run", "app_secrets_edit", "access_grant"]) assert.equal(TOOL_ACCESS[t], "local", t);
});

test("a token opens its grant until it expires, and only its own", async () => {
  const file = path.join(tempDir("stardust-access-"), "stardust-access.yaml");
  const { token, grant } = await grantAccess(file, { name: "ana", roles: { "shop-test": "deployer", "shop-prod": "viewer" }, days: 30 }, NOW);
  assert.match(token, /^sdt_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
  const kept = readFileSync(file, "utf8");
  assert.ok(!kept.includes(token.slice(18)), "the file keeps a hash, never the token");
  const grants = await readAccess(file);
  assert.equal(verifyToken(grants, token, NOW)?.name, "ana");
  assert.equal(grant.expires, "2027-01-06");
  assert.equal(verifyToken(grants, token, new Date("2027-01-06T23:00:00Z"))?.name, "ana", "valid through its last day");
  assert.equal(verifyToken(grants, token, new Date("2027-01-07T00:00:01Z")), undefined, "expired");
  assert.equal(verifyToken(grants, token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"), NOW), undefined, "another secret");
  assert.equal(verifyToken(grants, "sdt_nothing", NOW), undefined);
  await assert.rejects(grantAccess(file, { name: "ana", roles: { "*": "viewer" } }, NOW), /already has a token/);
  await revokeAccess(file, "ana");
  assert.equal(verifyToken(await readAccess(file), token, NOW), undefined, "revoked");
});

test("roles reach only their tools, on their clusters", () => {
  const grant = { name: "ana", id: "0123456789ab", hash: "0".repeat(64), roles: { "shop-test": "deployer" as const, "*": "viewer" as const }, expires: "2027-01-01" };
  const offered = offeredTools(grant);
  assert.ok(offered.has("apps_apply") && offered.has("apps_plan"));
  assert.ok(!offered.has("platform_apply") && !offered.has("apply") && !offered.has("destroy"));
  assert.equal(refusal(grant, "apps_apply", ["shop-test"]), undefined);
  assert.match(refusal(grant, "apps_apply", ["shop-prod"]) ?? "", /needs the role deployer; the token of 'ana' has the role viewer/);
  assert.equal(refusal(grant, "apps_plan", ["shop-prod"]), undefined, "* gives viewer everywhere");
  assert.match(refusal(grant, "destroy", ["shop-test"]) ?? "", /only on the owner's computer/);
  assert.throws(() => parseAccess("access:\n  - { name: x, id: 0123456789ab, hash: \"" + "0".repeat(64) + "\", roles: { prod: admin }, expires: 2027-01-01 }"), /must be one of viewer, deployer, operator/);
});

test("paths given to the gateway stay inside the repository", () => {
  const root = tempDir("stardust-repo-");
  assert.equal(inRepository(root, "prod/stardust.yaml"), path.join(root, "prod", "stardust.yaml"));
  for (const p of ["../x.yaml", "/etc/passwd", "C:/x.yaml", "prod/../../x.yaml", ".git/config", ""]) assert.throws(() => inRepository(root, p), /not a path inside the repository/, p);
});

/** A repository with two specs and a grant, and a client of a gateway serving it. */
async function setup(roles: Record<string, "viewer" | "deployer" | "operator">) {
  const root = tempDir("stardust-gw-");
  mkdirSync(path.join(root, "test"));
  mkdirSync(path.join(root, "prod"));
  const base = readFileSync("examples/digitalocean-small.yaml", "utf8");
  writeFileSync(path.join(root, "test", "stardust.yaml"), base.replace(/^name: .*$/m, "name: shop-test"));
  writeFileSync(path.join(root, "prod", "stardust.yaml"), base.replace(/^name: .*$/m, "name: shop-prod"));
  copyFileSync("examples/digitalocean-small.yaml", path.join(root, "not-a-spec-copy.yaml"));
  const { token } = await grantAccess(path.join(root, "stardust-access.yaml"), { name: "ana", roles }, NOW);
  const lines: string[] = [];
  const gw = createGateway({ root, log: (l) => lines.push(l), now: () => NOW, git: async () => "abc1234" });
  const fetcher = (url: string | URL | Request, init?: RequestInit) => gw.handle(new Request(url, init));
  const connect = async (bearer = token) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://gateway.test/mcp"), { fetch: fetcher, requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
    return client;
  };
  return { root, token, lines, gw, connect };
}

const firstText = (r: any): string => r.content[0].text;

test("the gateway asks for a valid token", async () => {
  const { gw } = await setup({ "*": "viewer" });
  const res = await gw.handle(new Request("http://gateway.test/mcp", { method: "POST", body: "{}" }));
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/);
  const bad = await gw.handle(new Request("http://gateway.test/mcp", { method: "POST", body: "{}", headers: { authorization: "Bearer sdt_000000000000_" + "A".repeat(43) } }));
  assert.equal(bad.status, 401);
  assert.equal((await gw.handle(new Request("http://gateway.test/healthz"))).status, 200);
});

test("a viewer sees only reading tools, and is refused the rest on a cluster", async () => {
  const { connect, lines } = await setup({ "shop-test": "viewer" });
  const client = await connect();
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(tools.includes("gateway_info") && tools.includes("apps_plan") && tools.includes("validate"));
    assert.ok(!tools.includes("apps_apply") && !tools.includes("apply") && !tools.includes("credentials"), tools.join(","));
    const info = firstText(await client.callTool({ name: "gateway_info", arguments: {} }));
    assert.match(info, /ana: viewer on shop-test/);
    assert.match(info, /- test\/stardust.yaml: shop-test \(viewer\)/);
    assert.match(info, /- prod\/stardust.yaml: shop-prod \(no role\)/);
    // A tool not offered is refused even when called by name.
    const hidden = await client.callTool({ name: "apps_apply", arguments: { specFile: "test/stardust.yaml", planId: "x" } });
    assert.ok(hidden.isError);
    const prod = await client.callTool({ name: "apps_plan", arguments: { specFile: "prod/stardust.yaml" } });
    assert.ok(prod.isError);
    assert.match(firstText(prod), /apps_plan on 'shop-prod' needs the role viewer; the token of 'ana' has no role there/);
    const outside = await client.callTool({ name: "apps_plan", arguments: { specFile: "../outside.yaml" } });
    assert.match(firstText(outside), /not a path inside the repository/);
    // A name would be looked up in the gateway machine's inventory, past the roles.
    const named = await client.callTool({ name: "status", arguments: { cluster: "shop-prod" } });
    assert.ok(named.isError);
    assert.match(firstText(named), /give specFile, a path in the repository/);
    assert.ok(!tools.includes("inventory"), "the inventory reads the owner's tokens: never through the gateway");
    const audit = lines.map((l) => JSON.parse(l));
    assert.ok(audit.some((a) => a.who === "ana" && a.tool === "apps_plan" && a.targets?.[0] === "shop-prod" && a.ok === false && a.commit === "abc1234"));
  } finally {
    await client.close();
  }
});

test("an apply takes only an id a plan gave through the gateway", async () => {
  const { connect } = await setup({ "shop-test": "deployer" });
  const client = await connect();
  try {
    const r = await client.callTool({ name: "apps_apply", arguments: { specFile: "test/stardust.yaml", planId: "0123456789abcdef" } });
    assert.ok(r.isError);
    assert.match(firstText(r), /was not given by a plan made through this gateway for apps_apply/);
  } finally {
    await client.close();
  }
});

test("a revoked token stops working at the next request", async () => {
  const { root, connect, token } = await setup({ "*": "viewer" });
  const client = await connect();
  assert.ok((await client.listTools()).tools.length > 0);
  await client.close();
  await revokeAccess(path.join(root, "stardust-access.yaml"), "ana");
  await assert.rejects(connect(token), /401|not valid/);
});

test("stardust access lists and revokes, and never prints a token outside a terminal", async () => {
  const { runAccessCommand } = await import("../src/access-commands.js");
  const file = path.join(tempDir("stardust-access-cli-"), "stardust-access.yaml");
  await grantAccess(file, { name: "ana", roles: { "*": "viewer" } }, NOW);
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    await runAccessCommand("access", file, [], {});
    if (!process.stdout.isTTY) await assert.rejects(runAccessCommand("access", file, ["grant"], { name: "bob", role: ["*=viewer"] }), /runs only in a terminal/);
    await assert.rejects(runAccessCommand("access", file, ["revoke"], {}), /needs --name/);
    await runAccessCommand("access", file, ["revoke"], { name: "ana" });
    await assert.rejects(runAccessCommand("access", file, ["rotate"], {}), /the actions are list, grant, revoke and second-person/);
  } finally {
    console.log = log;
  }
  assert.match(out[0] ?? "", /ana: viewer on every cluster/);
  assert.match(out[1] ?? "", /Revoked the token of 'ana'/);
  assert.equal((await readAccess(file)).length, 0);
});

test("plans made through the gateway survive a restart, and expire with their preview", async () => {
  const { PlanStore } = await import("../src/gateway-guards.js");
  const file = path.join(tempDir("stardust-plans-"), ".stardust", "gateway-plans.json");
  let t = NOW.getTime();
  await new PlanStore(file, () => t).update([{ id: "a1", by: "ana", tool: "apps_apply" }]);
  const again = new PlanStore(file, () => t);
  assert.deepEqual(await again.get("a1"), { by: "ana", tool: "apps_apply", at: NOW.getTime() });
  await again.update([], "a1");
  assert.equal(await new PlanStore(file, () => t).get("a1"), undefined, "used once");
  await again.update([{ id: "b2", by: "ana", tool: "apps_apply" }]);
  t += 16 * 60_000;
  assert.equal(await new PlanStore(file, () => t).get("b2"), undefined, "older than 15 minutes");
});

/** A plan id kept by a gateway that ran before in the same checkout. */
const seedPlan = (root: string, id: string, by: string) => {
  mkdirSync(path.join(root, ".stardust"), { recursive: true });
  writeFileSync(path.join(root, ".stardust", "gateway-plans.json"), JSON.stringify({ [id]: { by, tool: "apps_apply", at: NOW.getTime() } }));
};

test("a cluster that asks for a second person refuses the apply of who made the plan", async () => {
  const { root, connect, lines } = await setup({ "shop-test": "deployer" });
  const file = path.join(root, "stardust-access.yaml");
  const { setSecondPerson, listAccess } = await import("../src/access.js");
  assert.match(await setSecondPerson(file, "shop-test", true), /someone else than who made it/);
  const { token: olga } = await grantAccess(file, { name: "olga", roles: { "shop-test": "deployer" } }, NOW);
  assert.match(await listAccess(file, NOW), /A second person applies on shop-test/);
  assert.match(readFileSync(file, "utf8"), /secondPerson:\n {2}- shop-test/, "a grant keeps the option");
  seedPlan(root, "0123456789abcdef", "ana");
  const ana = await connect();
  try {
    const own = await ana.callTool({ name: "apps_apply", arguments: { specFile: "test/stardust.yaml", planId: "0123456789abcdef" } });
    assert.match(firstText(own), /On 'shop-test' a second person applies: ana made this plan/);
    assert.match(firstText(await ana.callTool({ name: "gateway_info", arguments: {} })), /shop-test \(deployer, a second person applies\)/);
  } finally {
    await ana.close();
  }
  const other = await connect(olga);
  try {
    const r = await other.callTool({ name: "apps_apply", arguments: { specFile: "test/stardust.yaml", planId: "0123456789abcdef" } });
    // Past the gateway's checks: it reaches the tool, which finds no cluster deployed here.
    assert.doesNotMatch(firstText(r), /second person|was not given by a plan/);
  } finally {
    await other.close();
  }
  const audit = lines.map((l) => JSON.parse(l));
  assert.ok(audit.some((a) => a.who === "olga" && a.tool === "apps_apply" && a.plannedBy === "ana"));
  assert.ok(audit.some((a) => a.who === "ana" && a.tool === "gateway_info" && a.ok === true), "gateway_info is logged too");
  assert.match(await setSecondPerson(file, "shop-test", false), /may apply it too/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /secondPerson/);
});

test("too many wrong tokens from one address make it wait, and only that address", async () => {
  const { gw, token, lines } = await setup({ "*": "viewer" });
  const { MAX_FAILURES, clientAddress } = await import("../src/gateway-guards.js");
  const post = (bearer: string, peer: string, headers: Record<string, string> = {}) =>
    gw.handle(new Request("http://gateway.test/mcp", { method: "POST", body: "{}", headers: { authorization: `Bearer ${bearer}`, ...headers } }), peer);
  const wrong = "sdt_000000000000_" + "A".repeat(43);
  for (let i = 0; i < MAX_FAILURES; i++) assert.equal((await post(wrong, "203.0.113.9")).status, 401);
  const blocked = await post(token, "203.0.113.9");
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.notEqual((await post(token, "198.51.100.4")).status, 429, "another address is not affected");
  assert.ok(lines.some((l) => JSON.parse(l).address === "203.0.113.9" && JSON.parse(l).error === "token not valid"));
  // Behind a proxy on the same machine, the address is the one it adds; from elsewhere, the header is the caller's.
  const via = (peer: string) => clientAddress(new Request("http://x/", { headers: { "x-forwarded-for": "10.0.0.1, 203.0.113.9" } }), peer);
  assert.equal(via("127.0.0.1"), "203.0.113.9");
  assert.equal(via("198.51.100.4"), "198.51.100.4");
});

test("the gateway fails closed when it cannot read its branch for too long", async () => {
  const root = tempDir("stardust-gw-");
  const { token } = await grantAccess(path.join(root, "stardust-access.yaml"), { name: "ana", roles: { "*": "viewer" } }, NOW);
  let at = NOW.getTime();
  let reachable = false;
  const git = async (args: string[]) => {
    if (args[0] === "fetch" && !reachable) throw new Error("could not reach origin");
    if (args[0] === "show") return readFileSync(path.join(root, "stardust-access.yaml"), "utf8");
    return "abc1234";
  };
  const lines: string[] = [];
  const gw = createGateway({ root, branch: "main", log: (l) => lines.push(l), now: () => new Date(at), git });
  const initialize = () =>
    gw.handle(
      new Request("http://gateway.test/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
      }),
    );
  const first = await initialize();
  assert.equal(first.status, 503, "never read the branch: no grant is trusted");
  assert.match(await first.text(), /since it started/);
  assert.match(lines.at(-1)!, /"branch not read"/);
  reachable = true;
  assert.equal((await initialize()).status, 200);
  reachable = false;
  at += 4 * 60_000;
  assert.equal((await initialize()).status, 200, "for a few minutes, the grants read before");
  at += 2 * 60_000;
  const late = await initialize();
  assert.equal(late.status, 503);
  assert.match(await late.text(), /for 6 minutes/);
});

test("the gateway never holds the credentials that create or delete machines", () => {
  const env: Record<string, string | undefined> = { STARDUST_CSI_TOKEN: "volumes", STARDUST_VULTR_SETUP_KEY: "x" };
  for (const name of Object.values(DEPLOY_CREDENTIAL)) env[name] = "deploy";
  const said = dropMachineCredentials(env);
  assert.deepEqual(Object.keys(env), ["STARDUST_CSI_TOKEN"], "only what the clusters need stays");
  assert.match(said ?? "", /DIGITALOCEAN_TOKEN.*STARDUST_VULTR_SETUP_KEY/);
  assert.equal(dropMachineCredentials(env), undefined);
});
