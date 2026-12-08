import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { chosenProject, describeGcpSetup, planGcpSetup, runGcpSetup } from "../src/gcp-setup.js";
import { GCP_FIREWALL_ROLE } from "../src/requirements.js";
import { parseSpec } from "../src/spec.js";

const spec = (extra = "") => parseSpec(`
name: shop
provider: gcp
region: us-central1
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, autoscale: { min: 2, max: 3 } }]
${extra}`);

const temp = () => mkdtempSync(path.join(os.tmpdir(), "gcp-setup-"));
type Answer = { status: number; body?: unknown };

/** A Google that answers by method and URL, and records what was asked. */
function google(answer: (method: string, url: string, body: any) => Answer | undefined) {
  const asked: string[] = [];
  const bodies: Record<string, any> = {};
  const request = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const key = `${method} ${url}`;
    asked.push(key);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    bodies[key] = body;
    const a = answer(method, url, body) ?? { status: 404, body: { error: { message: "not found" } } };
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status });
  }) as typeof fetch;
  return { request, asked, bodies };
}

const token = () => "user-token";

test("a project that does not exist is created, linked to the only billing account, and gets everything", async () => {
  const g = google((m, url) => {
    if (url.includes("/billingAccounts")) return { status: 200, body: { billingAccounts: [{ name: "billingAccounts/AAA-BBB", open: true }] } };
    if (url.includes("cloudresourcemanager") && m === "GET") return { status: 403, body: { error: { message: "denied" } } };
    return undefined;
  });
  const dir = temp();
  const plan = await planGcpSetup(spec("platform: { storage: true }"), dir, { project: "shop-test1" }, {}, g.request, token);
  assert.equal(plan.project, "shop-test1");
  assert.equal(plan.createProject, true);
  assert.equal(plan.linkBilling, "billingAccounts/AAA-BBB");
  assert.deepEqual(plan.apis, ["compute.googleapis.com", "cloudresourcemanager.googleapis.com", "iam.googleapis.com", "storage.googleapis.com"]);
  assert.equal(plan.image, "talos-v1-14-7");
  assert.equal(plan.role, "create");
  assert.deepEqual(plan.accounts.map((a) => a.variable), ["GOOGLE_CREDENTIALS", "STARDUST_AUTOSCALER_TOKEN", "STARDUST_CSI_TOKEN"]);
  const autoscaler = plan.accounts.find((a) => a.id === "stardust-autoscaler")!;
  assert.ok(autoscaler.roles.includes("projects/shop-test1/roles/stardustFirewallRules"));
  assert.ok(!autoscaler.roles.includes("roles/compute.securityAdmin"));
  assert.deepEqual(plan.sets, ["GOOGLE_PROJECT", "GOOGLE_CREDENTIALS", "STARDUST_AUTOSCALER_TOKEN", "STARDUST_CSI_TOKEN"]);
  const text = describeGcpSetup(spec(), plan).join("\n");
  assert.match(text, /Creates the project shop-test1/);
  assert.match(text, /billing account AAA-BBB/);
  assert.match(text, /Uploads the Talos image talos-v1-14-7/);
  assert.equal(await chosenProject(dir, {}), "shop-test1", "apply acts on the project the plan chose");
  assert.ok(g.asked.every((a) => a.startsWith("GET")), "the plan changes nothing");
});

test("with several billing accounts the user has to say which", async () => {
  const g = google((m, url) => (url.includes("/billingAccounts") ? { status: 200, body: { billingAccounts: [{ name: "billingAccounts/A", displayName: "Personal" }, { name: "billingAccounts/B", displayName: "Work" }] } } : m === "GET" && url.includes("cloudresourcemanager") ? { status: 403 } : undefined));
  await assert.rejects(planGcpSetup(spec(), temp(), { project: "shop-test2" }, {}, g.request, token), /several: A \(Personal\), B \(Work\)\. Say which with billingAccount/);
  const chosen = await planGcpSetup(spec(), temp(), { project: "shop-test2", billingAccount: "B" }, {}, g.request, token);
  assert.equal(chosen.linkBilling, "billingAccounts/B");
});

/** A project that exists, with billing, the APIs and the image: only the accounts are missing. */
function readyProject({ keysForbidden = false, roleDeleted = false, rolePermissions = GCP_FIREWALL_ROLE.permissions } = {}) {
  let policyReads = 0;
  let policySets = 0;
  return google((m, url, body) => {
    if (m === "GET" && url.endsWith("/v3/projects/shop-ready")) return { status: 200, body: { name: "projects/123" } };
    if (url.endsWith("/billingInfo")) return { status: 200, body: { billingEnabled: true } };
    if (url.includes("/services?")) return { status: 200, body: { services: ["compute", "cloudresourcemanager", "iam", "storage"].map((s) => ({ config: { name: `${s}.googleapis.com` } })) } };
    if (url.includes("/global/images/") || url.endsWith("/global/networks/default")) return { status: 200, body: {} };
    if (url.includes("/roles/stardustFirewallRules")) return { status: 200, body: roleDeleted ? { deleted: true } : { includedPermissions: rolePermissions } };
    if (url.endsWith("serviceAccounts?pageSize=1")) return { status: 200, body: {} };
    if (url.endsWith(":getIamPolicy")) {
      policyReads++;
      return { status: 200, body: { etag: `e${policyReads}`, bindings: [{ role: "roles/compute.viewer", members: ["user:owner@example.com"] }] } };
    }
    if (url.endsWith(":setIamPolicy")) return ++policySets === 1 ? { status: 409, body: { error: { message: "changed" } } } : { status: 200, body: body.policy };
    if (m === "POST" && url.endsWith("/serviceAccounts")) return { status: 200, body: {} };
    if (m === "POST" && url.endsWith("/keys")) return keysForbidden ? { status: 400, body: { error: { message: "Key creation is not allowed on this service account." } } } : { status: 200, body: { privateKeyData: Buffer.from(`{"type":"service_account","client_email":"${url.split("/serviceAccounts/")[1]!.split("/")[0]}"}`).toString("base64") } };
    return undefined;
  });
}

test("on a ready project it creates the accounts, grants their roles again after a conflict, and returns their keys", async () => {
  const g = readyProject();
  const plan = await planGcpSetup(spec(), temp(), {}, { GOOGLE_PROJECT: "shop-ready" }, g.request, token);
  assert.equal(plan.createProject, false);
  assert.equal(plan.linkBilling, undefined);
  assert.deepEqual(plan.apis, []);
  assert.equal(plan.image, undefined);
  assert.equal(plan.role, undefined);
  assert.deepEqual(plan.sets, ["GOOGLE_CREDENTIALS", "STARDUST_AUTOSCALER_TOKEN"], "GOOGLE_PROJECT is set already");
  const { values, lines } = await runGcpSetup(spec(), temp(), {}, { GOOGLE_PROJECT: "shop-ready" }, g.request, token, async () => undefined);
  assert.deepEqual(Object.keys(values).sort(), ["GOOGLE_CREDENTIALS", "STARDUST_AUTOSCALER_TOKEN"]);
  assert.match(values.STARDUST_AUTOSCALER_TOKEN!, /stardust-autoscaler@shop-ready\.iam\.gserviceaccount\.com/);
  const sets = g.asked.filter((a) => a.endsWith(":setIamPolicy"));
  assert.equal(sets.length, 2, "the 409 is tried again");
  const policy = g.bodies[sets[1]!].policy;
  const members = (role: string) => policy.bindings.find((b: any) => b.role === role)?.members ?? [];
  assert.ok(members("roles/compute.viewer").includes("user:owner@example.com"), "what was there stays");
  assert.ok(members("roles/compute.viewer").includes("serviceAccount:stardust-autoscaler@shop-ready.iam.gserviceaccount.com"));
  assert.deepEqual(members("projects/shop-ready/roles/stardustFirewallRules"), ["serviceAccount:stardust-autoscaler@shop-ready.iam.gserviceaccount.com"]);
  assert.ok(!g.asked.some((a) => a.includes("storage.googleapis.com")), "the image is there: nothing is uploaded");
  assert.ok(lines.some((l) => /Created the service account stardust-deploy@/.test(l)));
});

test("an organization that forbids keys gets told what to change", async () => {
  await assert.rejects(runGcpSetup(spec(), temp(), {}, { GOOGLE_PROJECT: "shop-ready" }, readyProject({ keysForbidden: true }).request, token, async () => undefined), /iam\.disableServiceAccountKeyCreation/);
});

test("credentials already set are left alone, and other providers are refused", async () => {
  const plan = await planGcpSetup(spec(), temp(), {}, { GOOGLE_PROJECT: "shop-ready", GOOGLE_CREDENTIALS: "{}", STARDUST_AUTOSCALER_TOKEN: "{}" }, readyProject().request, token);
  assert.deepEqual(plan.accounts, []);
  assert.match(describeGcpSetup(spec(), plan).join("\n"), /Sets nothing/);
  await assert.rejects(planGcpSetup(parseSpec(`
name: shop
provider: hetzner
region: nbg1
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]`), temp(), {}, {}, readyProject().request, token), /for specs on Google Cloud/);
});

test("a custom role made before a permission was asked for gets it added", async () => {
  const g = readyProject({ rolePermissions: ["compute.firewalls.update", "compute.networks.updatePolicy"] });
  const plan = await planGcpSetup(spec(), temp(), {}, { GOOGLE_PROJECT: "shop-ready" }, g.request, token);
  assert.equal(plan.role, "update");
  // Also when its key was already made: the cluster that runs has the old role.
  const set = await planGcpSetup(spec(), temp(), {}, { GOOGLE_PROJECT: "shop-ready", STARDUST_AUTOSCALER_TOKEN: "{}" }, g.request, token);
  assert.equal(set.role, "update");
  assert.match(describeGcpSetup(spec(), plan).join("\n"), /Adds the permissions it lacks to the custom role stardustFirewallRules.*compute\.securityPolicies\.update/);
});

test("a custom role deleted less than 7 days ago is brought back: Google does not let its id be used again", async () => {
  const g = readyProject({ roleDeleted: true });
  const env = { GOOGLE_PROJECT: "shop-ready" };
  const plan = await planGcpSetup(spec(), temp(), {}, env, g.request, token);
  assert.equal(plan.role, "undelete");
  assert.match(describeGcpSetup(spec(), plan).join("\n"), /Brings back \(it was deleted\) the custom role/);
  await runGcpSetup(spec(), temp(), {}, env, g.request, token, async () => undefined);
  assert.ok(g.asked.some((a) => a.startsWith("POST") && a.endsWith("/roles/stardustFirewallRules:undelete")));
  assert.ok(!g.asked.some((a) => a.startsWith("POST") && a.endsWith("/projects/shop-ready/roles")));
});

test("it waits until Google accepts each new key, which it refuses for a few seconds", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  let grants = 0;
  const base = readyProject().request;
  const request = (async (url: string, init?: RequestInit) => {
    if (url.includes("oauth2")) return new Response(JSON.stringify(++grants < 3 ? { error: "invalid_grant" } : { access_token: "t" }), { status: grants < 3 ? 400 : 200 });
    if (url.endsWith("/keys")) return new Response(JSON.stringify({ privateKeyData: Buffer.from(JSON.stringify({ type: "service_account", client_email: "x@shop-ready.iam.gserviceaccount.com", private_key: pem })).toString("base64") }));
    return base(url, init);
  }) as typeof fetch;
  const pauses: number[] = [];
  const { lines } = await runGcpSetup(spec(), temp(), {}, { GOOGLE_PROJECT: "shop-ready", STARDUST_AUTOSCALER_TOKEN: "{}" }, request, token, async (ms) => void pauses.push(ms));
  assert.equal(grants, 3, "refused twice, then accepted");
  assert.ok(pauses.filter((ms) => ms === 5_000).length >= 2);
  assert.ok(!lines.some((l) => /did not accept/.test(l)));
});
