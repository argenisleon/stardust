import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import type { Fetch } from "../src/check.js";
import { checkBeforePlan } from "../src/plan-checks.js";
import { checkEverything, checkPrerequisites, type Probe } from "../src/preflight.js";
import { parseSpec } from "../src/spec.js";
import { parseWitness } from "../src/witness/spec.js";
import { tempDir } from "./tmp.js";

const REGIONS: Record<string, string> = { digitalocean: "nyc3", hetzner: "nbg1", vultr: "ewr", gcp: "us-central1" };

const spec = (provider = "vultr", extra = "") => parseSpec(`
name: shop
provider: ${provider}
region: ${REGIONS[provider]}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
${extra}`);

const installed: Probe = async () => {};
const notInstalled = (...commands: string[]): Probe => async (command) => {
  if (commands.includes(command)) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
};

/** Answers each request with what `answer` says (200 and an empty body otherwise), and records what was asked. */
function web(answer: (url: string, init?: RequestInit) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined) {
  const asked: string[] = [];
  const fetchFn: Fetch = async (url, init) => {
    asked.push(`${init?.method ?? "GET"} ${url}`);
    const a = answer(url, init) ?? { status: 200, body: {} };
    // A HEAD answer has no body.
    return new Response(init?.method === "HEAD" ? null : JSON.stringify(a.body ?? {}), { status: a.status, headers: a.headers });
  };
  return { fetchFn, asked };
}

const DIGEST = `sha256:${"a".repeat(64)}`;
const byName = (results: Awaited<ReturnType<typeof checkPrerequisites>>, name: string) => results.find((r) => r.name === name);

test("a program that is not installed is found before any machine is created", async () => {
  const results = await checkPrerequisites(spec(), {}, web(() => undefined).fetchFn, notInstalled("kubectl"));
  assert.equal(byName(results, "OpenTofu")!.status, "ok");
  assert.equal(byName(results, "kubectl")!.status, "failed");
  assert.match(byName(results, "kubectl")!.detail, /STARDUST_KUBECTL/);

  // A program that is there but exits with an error is still installed.
  const failing: Probe = async () => { throw new Error("exit code 1"); };
  assert.ok((await checkPrerequisites(spec(), {}, web(() => undefined).fetchFn, failing)).every((r) => r.status === "ok"));
});

test("plan refuses for the same things check finds, in its one message, and not for a check that could not be made", async () => {
  const env = { VULTR_API_KEY: "k", STARDUST_TOFU: "/opt/tofu" };
  const fine = web(() => undefined).fetchFn;
  await assert.rejects(
    checkBeforePlan(spec(), false, env, fine, notInstalled("/opt/tofu")),
    /Not planned: 1 of what check tries would make apply fail[\s\S]*OpenTofu: failed\. Not found \('\/opt\/tofu'\)[\s\S]*--skip-check/,
  );
  const apps = "apps: [{ name: web, image: ghcr.io/acme/web:1, port: 80 }]";
  const noImage = web((url) => (url.includes("/manifests/") ? { status: 404 } : undefined)).fetchFn;
  await assert.rejects(checkBeforePlan(spec("vultr", apps), false, env, noImage, installed), /image ghcr\.io\/acme\/web:1: failed/);
  // The registry does not answer: nothing is known of the image, so plan goes on and says it was not tried.
  const down: Fetch = async (url, init) => {
    if (String(url).includes("ghcr.io")) throw new Error("fetch failed");
    return fine(url, init);
  };
  const lines = await checkBeforePlan(spec("vultr", apps), false, env, down, installed);
  assert.match(lines.join("\n"), /image ghcr\.io\/acme\/web:1: not tried\. Could not check it: fetch failed/);
  // Skipped: no program is looked for either.
  const never: Probe = async () => assert.fail("a program was run");
  assert.match((await checkBeforePlan(spec(), true, {}, fine, never))[0]!, /nothing tried \(skip-check\)/);
});

test("every image of the apps is looked up, public ones too, and one pinned to a digest is not", async () => {
  const s = spec("vultr", `apps:
  - { name: web, image: "ghcr.io/acme/web:main", port: 80 }
  - { name: worker, image: "ghcr.io/acme/worker:main" }
  - { name: proxy, image: "docker.io/library/nginx:1.29" }
  - { name: fixed, image: "ghcr.io/acme/fixed@${DIGEST}" }`);
  const registry = web((url) => {
    if (url.includes("/manifests/")) return url.includes("acme/worker") ? { status: 404 } : { status: 200, headers: { "docker-content-digest": DIGEST } };
    return { status: 200, body: { token: "t" } };
  });
  const results = await checkPrerequisites(s, {}, registry.fetchFn, installed);
  assert.equal(byName(results, "image ghcr.io/acme/web:main")!.status, "ok");
  assert.equal(byName(results, "image docker.io/library/nginx:1.29")!.status, "ok");
  const worker = byName(results, "image ghcr.io/acme/worker:main")!;
  assert.equal(worker.status, "failed");
  assert.match(worker.detail, /does not exist yet/);
  assert.match(byName(results, `image ghcr.io/acme/fixed@${DIGEST}`)!.detail, /not looked up/);
  assert.ok(!registry.asked.some((a) => a.includes("acme/fixed")));
  assert.ok(registry.asked.every((a) => a.startsWith("GET ") || a.startsWith("HEAD ")), "only reads");
});

test("an SSH key the DigitalOcean account does not have fails; a token that cannot read keys is left to its own line", async () => {
  const s = spec("digitalocean", `providers: { digitalocean: { sshKeys: ["111", "aa:bb"] } }`);
  const account = (status: (key: string) => number) => web((url) => ({ status: status(decodeURIComponent(url.split("/account/keys/")[1] ?? "")) }));
  const name = "providers.digitalocean.sshKeys";
  const env = { DIGITALOCEAN_TOKEN: "t" };

  assert.equal(byName(await checkPrerequisites(s, env, account(() => 200).fetchFn, installed), name)!.status, "ok");
  const unknown = byName(await checkPrerequisites(s, env, account((k) => (k === "aa:bb" ? 404 : 200)).fetchFn, installed), name)!;
  assert.equal(unknown.status, "failed");
  assert.match(unknown.detail, /no SSH key aa:bb/);
  assert.equal(byName(await checkPrerequisites(s, env, account(() => 403).fetchFn, installed), name), undefined);
  assert.equal(byName(await checkPrerequisites(s, {}, account(() => 404).fetchFn, installed), name), undefined, "without a token nothing is asked");
});

test("Hetzner needs its Talos snapshot, found by the label of the spec", async () => {
  const hetzner = (images: unknown[]) => web(() => ({ status: 200, body: { images } }));
  const name = "Talos image in Hetzner";
  const none = hetzner([]);
  const missing = byName(await checkPrerequisites(spec("hetzner"), { HCLOUD_TOKEN: "t" }, none.fetchFn, installed), name)!;
  assert.equal(missing.status, "failed");
  assert.match(missing.detail, /os=talos/);
  assert.ok(none.asked.some((a) => a.includes("label_selector=os%3Dtalos") && a.includes("architecture=x86")));

  const custom = hetzner([{ id: 1 }]);
  const s = spec("hetzner", `providers: { hetzner: { imageSelector: "talos=1.14" } }`);
  assert.equal(byName(await checkPrerequisites(s, { HCLOUD_TOKEN: "t" }, custom.fetchFn, installed), name)!.status, "ok");
  assert.ok(custom.asked.some((a) => a.includes("label_selector=talos%3D1.14")));
});

test("Google Cloud needs the Talos image in the project, under the name the spec gives or the default one", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = JSON.stringify({ type: "service_account", client_email: "s@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "p" });
  const google = (imageStatus: number) => web((url) => (url.includes("/global/images/") ? { status: imageStatus } : { status: 200, body: { access_token: "a" } }));
  const name = "Talos image in Google Cloud";

  const absent = google(404);
  const missing = byName(await checkPrerequisites(spec("gcp", "talosVersion: v1.14.7"), { GOOGLE_CREDENTIALS: key }, absent.fetchFn, installed), name)!;
  assert.equal(missing.status, "failed");
  assert.match(missing.detail, /no image 'talos-v1-14-7'/);
  assert.ok(absent.asked.some((a) => a.endsWith("/projects/p/global/images/talos-v1-14-7")));

  const s = spec("gcp", `providers: { gcp: { image: "my-talos" } }`);
  assert.equal(byName(await checkPrerequisites(s, { GOOGLE_CREDENTIALS: key }, google(200).fetchFn, installed), name)!.status, "ok");
  assert.equal(byName(await checkPrerequisites(s, { GOOGLE_CREDENTIALS: key }, google(403).fetchFn, installed), name), undefined, "it cannot tell without the permission");
});

test("a check that cannot be made says so, as those of the credentials do, and lets the others run", async () => {
  const down: Fetch = async () => { throw new Error("getaddrinfo ENOTFOUND api.hetzner.cloud"); };
  const results = await checkPrerequisites(spec("hetzner"), { HCLOUD_TOKEN: "t" }, down, installed);
  assert.equal(byName(results, "Talos image in Hetzner")!.status, "failed");
  assert.match(byName(results, "Talos image in Hetzner")!.detail, /^Could not check it: /);
  assert.equal(byName(results, "kubectl")!.status, "ok");
});

test("check gives the credentials first and then the rest; a witness only needs OpenTofu", async () => {
  const all = await checkEverything(spec("hetzner"), { HCLOUD_TOKEN: "t" }, web(() => ({ status: 200, body: { servers: [], images: [{ id: 1 }] } })).fetchFn, installed);
  assert.deepEqual(all.map((r) => r.name), ["HCLOUD_TOKEN", "OpenTofu", "kubectl", "Talos image in Hetzner", "machine sizes"]);

  const witness = parseWitness("witness: { name: eye, provider: hetzner, region: nbg1 }\n");
  const results = await checkEverything(witness, {}, web(() => undefined).fetchFn, notInstalled("tofu", "kubectl"));
  assert.equal(byName(results, "OpenTofu")!.status, "failed");
  assert.equal(byName(results, "kubectl"), undefined);
});

test("the MCP plan stops before OpenTofu runs when a program apply needs is not installed", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { readFileSync } = await import("node:fs");
  const { tempDir } = await import("./tmp.js");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !/TOKEN|PASSWORD|API_KEY/.test(k))) as Record<string, string>;
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", "src/mcp.ts"],
    env: { ...env, STARDUST_HOME: tempDir("stardust-mcp-"), STARDUST_TOFU: "stardust-no-such-tofu", STARDUST_KUBECTL: "stardust-no-such-kubectl" },
  }));
  try {
    const out = (await client.callTool({ name: "plan", arguments: { spec: readFileSync("examples/digitalocean-small.yaml", "utf8") } })) as { isError?: boolean; content: { text: string }[] };
    assert.equal(out.isError, true);
    assert.match(out.content[0]!.text, /^Not planned: [\s\S]*OpenTofu: failed\. Not found \('stardust-no-such-tofu'\)/);
    assert.match(out.content[0]!.text, /kubectl: failed\. Not found \('stardust-no-such-kubectl'\).*STARDUST_KUBECTL/);
  } finally {
    await client.close();
  }
});

test("plan refuses a secrets file of an app that is not in the folder of the spec (seen on 2026-12-08)", async () => {
  const env = { VULTR_API_KEY: "k", STARDUST_SECRETS_PASSWORD: "a password of sixteen" };
  const registry = web((url) => (url.includes("/manifests/") ? { status: 200, headers: { "docker-content-digest": DIGEST } } : { status: 200, body: { token: "t" } })).fetchFn;
  const s = spec("vultr", "apps: [{ name: cupones-core, image: ghcr.io/acme/core:1, port: 80, secrets: secrets/cupones-core.env }]");
  const empty = tempDir("stardust-no-secrets-");
  await assert.rejects(checkBeforePlan(s, false, env, registry, installed, empty), /Not planned: 1[\s\S]*secrets files: failed\. App 'cupones-core': secrets\/cupones-core\.env does not exist/);
  // check shows the same line.
  const line = (await checkEverything(s, env, registry, installed, empty)).find((r) => r.name === "secrets files");
  assert.equal(line?.status, "failed");
});
