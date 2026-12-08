import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AUTOSCALER_TOKEN } from "./autoscaler.js";
import { CATALOG } from "./catalog.js";
import { gcloudToken, GoogleError, googleApi, waitFor, type Call, type Request } from "./gcp-api.js";
import { googleToken, parseServiceAccount } from "./google.js";
import { GCP_FIREWALL_ROLE, requirements } from "./requirements.js";
import { SpecError, type Spec } from "./spec.js";
import { STORAGE } from "./storage.js";
import { gcpImageUrl } from "./talos-image.js";

/**
 * Prepares a Google Cloud project for a cluster from the user's gcloud session, instead of the steps of
 * docs/google-cloud.md: the project (created if missing) with billing linked, the APIs, the default network,
 * the Talos image, the custom role of the autoscaler, and one service account per credential of
 * requirements with only its roles. The keys are returned for the caller to keep; they are never printed.
 */

type Env = Record<string, string | undefined>;

const CRM = "https://cloudresourcemanager.googleapis.com";
const BILLING = "https://cloudbilling.googleapis.com/v1";
const USAGE = "https://serviceusage.googleapis.com/v1";
const IAM = "https://iam.googleapis.com/v1";
const COMPUTE = "https://compute.googleapis.com/compute/v1";
const STORAGE_API = "https://storage.googleapis.com";
/** Compute for the machines, Resource Manager for check, IAM for the accounts, Storage to upload the image. */
const APIS = ["compute.googleapis.com", "cloudresourcemanager.googleapis.com", "iam.googleapis.com", "storage.googleapis.com"];
/** The service account of each credential, one per project. */
const ACCOUNTS: Record<string, string> = { GOOGLE_CREDENTIALS: "stardust-deploy", [STORAGE.tokenEnv]: "stardust-volumes", [AUTOSCALER_TOKEN]: "stardust-autoscaler" };
const CHOICE_FILE = "gcp-setup.json";

export interface GcpAccount { variable: string; id: string; email: string; exists: boolean; roles: string[]; missing: string[] }
export interface GcpSetupPlan {
  project: string;
  createProject: boolean;
  /** The billing account to link, when the project has none. */
  linkBilling?: string;
  apis: string[];
  /** The Talos image to upload, unless the project has it. */
  image?: string;
  /**
   * The custom role of the autoscaler: created, brought back when it was deleted (Google keeps the id 7 days), or
   * given the permissions it lacks (a role made before stardust asked for them).
   */
  role?: "create" | "undelete" | "update";
  accounts: GcpAccount[];
  sets: string[];
  notes: string[];
}
export interface GcpChoice { project?: string; billingAccount?: string }

const set = (env: Env, name: string) => !!env[name]?.trim();
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const imageName = (spec: Spec) => spec.providers.gcp?.image ?? `talos-${(spec.talosVersion ?? CATALOG.talosVersion).replace(/\./g, "-")}`;
const roleName = (project: string, role: string) => role.replace("GOOGLE_PROJECT", project);

/**
 * The project of the cluster: GOOGLE_PROJECT, else the one chosen before, else a new id (ids are global to
 * Google, so it gets a random ending). Kept with the billing account chosen, so apply does what plan said.
 */
async function choose(spec: Spec, env: Env, dir: string, given: GcpChoice): Promise<Required<Pick<GcpChoice, "project">> & GcpChoice> {
  const file = path.join(dir, CHOICE_FILE);
  // SAFETY: written below by this function only.
  const before = JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as GcpChoice;
  const project = env.GOOGLE_PROJECT?.trim() || given.project || before.project || `${spec.name}-${randomBytes(3).toString("hex")}`.replace(/^[^a-z]/, "s").slice(0, 30);
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw new SpecError(`'${project}' is not a valid Google Cloud project id: 6 to 30 lowercase letters, digits and hyphens, starting with a letter.`);
  const choice = { project, billingAccount: given.billingAccount ?? before.billingAccount };
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(choice));
  return choice;
}

/** The project gcp_setup_plan chose, so apply refuses to act on another one. */
export async function chosenProject(dir: string, env: Env = process.env): Promise<string | undefined> {
  // SAFETY: written by choose() only.
  return env.GOOGLE_PROJECT?.trim() || (JSON.parse(await readFile(path.join(dir, CHOICE_FILE), "utf8").catch(() => "{}")) as GcpChoice).project;
}

interface BillingAccount { name: string; displayName?: string; open?: boolean }

/** Which billing account to link, or why none can be chosen. */
async function billingToLink(call: Call, project: string, exists: boolean, wanted: string | undefined): Promise<string | undefined> {
  if (exists) {
    const info = await call<{ billingEnabled?: boolean }>("GET", `${BILLING}/projects/${project}/billingInfo`);
    if (info.billingEnabled) return undefined;
  }
  if (wanted) return wanted.startsWith("billingAccounts/") ? wanted : `billingAccounts/${wanted}`;
  const { billingAccounts = [] } = await call<{ billingAccounts?: BillingAccount[] }>("GET", `${BILLING}/billingAccounts`);
  const open = billingAccounts.filter((b) => b.open !== false);
  if (open.length === 1) return open[0]!.name;
  if (!open.length) throw new SpecError(`Project '${project}' needs a billing account, and the account gcloud is logged in with may use none: it needs the role Billing Account User on one (seeing other projects billed is not enough). Ask who manages billing to grant it at https://console.cloud.google.com/billing, log gcloud in with that person's account, or create the project and link billing in the console and plan again with that project.`);
  throw new SpecError(`Project '${project}' needs a billing account and this gcloud account has several: ${open.map((b) => `${b.name.replace("billingAccounts/", "")} (${b.displayName ?? "no name"})`).join(", ")}. Say which with billingAccount.`);
}

/** The roles each credential not set yet gets, from requirements. */
function wantedAccounts(spec: Spec, env: Env, project: string): Omit<GcpAccount, "exists" | "missing">[] {
  return requirements(spec)
    .filter((r) => ACCOUNTS[r.name] && !set(env, r.name))
    .map((r) => ({ variable: r.name, id: ACCOUNTS[r.name]!, email: `${ACCOUNTS[r.name]}@${project}.iam.gserviceaccount.com`, roles: r.permissions.map((p) => roleName(project, p)) }));
}

interface Policy { bindings?: { role: string; members?: string[]; condition?: unknown }[]; etag?: string; version?: number }

const hasRole = (policy: Policy, email: string, role: string) => (policy.bindings ?? []).some((b) => b.role === role && !b.condition && b.members?.includes(`serviceAccount:${email}`));

async function planAccounts(call: ReturnType<typeof googleApi>, spec: Spec, env: Env, project: string, exists: boolean): Promise<GcpAccount[]> {
  const wanted = wantedAccounts(spec, env, project);
  const policy = exists ? await call<Policy>("POST", `${CRM}/v1/projects/${project}:getIamPolicy`, { options: { requestedPolicyVersion: 3 } }) : undefined;
  const iamOn = exists && (await call.soft(`${IAM}/projects/${project}/serviceAccounts?pageSize=1`)) !== undefined;
  return Promise.all(wanted.map(async (a) => {
    const found = iamOn && (await call.soft(`${IAM}/projects/${project}/serviceAccounts/${a.email}`)) !== undefined;
    return { ...a, exists: found, missing: a.roles.filter((r) => !policy || !hasRole(policy, a.email, r)) };
  }));
}

async function roleState(call: ReturnType<typeof googleApi>, project: string, iamOn: boolean): Promise<GcpSetupPlan["role"]> {
  const found = iamOn ? await call.soft<{ deleted?: boolean; includedPermissions?: string[] }>(`${IAM}/projects/${project}/roles/${GCP_FIREWALL_ROLE.id}`) : undefined;
  if (!found) return "create";
  if (found.deleted) return "undelete";
  return GCP_FIREWALL_ROLE.permissions.every((p) => found.includedPermissions?.includes(p)) ? undefined : "update";
}

async function enabledApis(call: ReturnType<typeof googleApi>, project: string): Promise<string[]> {
  const r = await call.soft<{ services?: { config?: { name?: string } }[] }>(`${USAGE}/projects/${project}/services?filter=state:ENABLED&pageSize=200`);
  return (r?.services ?? []).map((s) => s.config?.name ?? "");
}

/** Says what runGcpSetup would do. Reads only, except the local file with the project chosen. */
export async function planGcpSetup(spec: Spec, dir: string, given: GcpChoice = {}, env: Env = process.env, request: Request = fetch, token = () => gcloudToken(env)): Promise<GcpSetupPlan> {
  if (spec.provider !== "gcp") throw new SpecError(`gcp_setup is for specs on Google Cloud; '${spec.name}' is on ${spec.provider}.`);
  const { project, billingAccount } = await choose(spec, env, dir, given);
  const call = googleApi(token(), request);
  const exists = (await call.soft(`${CRM}/v3/projects/${project}`)) !== undefined;
  const linkBilling = await billingToLink(call, project, exists, billingAccount);
  const on = exists ? await enabledApis(call, project) : [];
  const apis = APIS.filter((a) => !on.includes(a));
  const computeOn = on.includes("compute.googleapis.com");
  const image = computeOn && (await call.soft(`${COMPUTE}/projects/${project}/global/images/${imageName(spec)}`)) ? undefined : imageName(spec);
  // With the autoscaler's key already set too: a role made before stardust asked for a permission lacks it.
  const autoscaled = requirements(spec).some((r) => r.name === AUTOSCALER_TOKEN);
  const iamOn = on.includes("iam.googleapis.com");
  const role = autoscaled && (iamOn || !set(env, AUTOSCALER_TOKEN)) ? await roleState(call, project, iamOn) : undefined;
  const accounts = await planAccounts(call, spec, env, project, exists);
  const notes = exists ? [] : [`Project '${project}' does not exist, or this gcloud account cannot see it: it is created. If someone else has it, plan again with another project id.`];
  const sets = [...(set(env, "GOOGLE_PROJECT") ? [] : ["GOOGLE_PROJECT"]), ...accounts.map((a) => a.variable)];
  return { project, createProject: !exists, ...(linkBilling ? { linkBilling } : {}), apis, ...(image ? { image } : {}), ...(role ? { role } : {}), accounts, sets, notes };
}

/** Whether the project is ready and every credential set: then there is nothing to apply. */
export const gcpSetupDone = (p: GcpSetupPlan) => !p.createProject && !p.linkBilling && !p.apis.length && !p.image && !p.role && !p.sets.length;

export function describeGcpSetup(spec: Spec, plan: GcpSetupPlan): string[] {
  const lines = [`Google Cloud project of '${spec.name}', with your gcloud session:`];
  if (plan.createProject) lines.push(`- Creates the project ${plan.project}.`);
  if (plan.linkBilling) lines.push(`- Links it to the billing account ${plan.linkBilling.replace("billingAccounts/", "")}: the project's machines, disks and load balancers are charged there.`);
  if (plan.apis.length) lines.push(`- Enables ${plan.apis.join(", ")}.`);
  lines.push("- Makes sure the network 'default', which the nodes use, exists.");
  if (plan.image) lines.push(`- Uploads the Talos image ${plan.image} (about 240 MB, through a temporary bucket deleted at the end; a few minutes). The image costs about 0.05 USD a month.`);
  if (plan.role) lines.push(`- ${ROLE_VERB[plan.role][0]} the custom role ${GCP_FIREWALL_ROLE.id}, with only ${GCP_FIREWALL_ROLE.permissions.join(", ")}, for the autoscaler.`);
  for (const a of plan.accounts) {
    const roles = a.missing.length ? `grants it ${a.missing.join(", ")}` : "it already has its roles";
    lines.push(`- ${a.exists ? "Uses" : "Creates"} the service account ${a.email}, ${roles}, and makes a new key for ${a.variable}.`);
  }
  lines.push(plan.sets.length ? `Sets ${plan.sets.join(", ")}.` : "- Sets nothing: every credential is set already.");
  return [...lines, ...plan.notes];
}

interface Ctx { call: ReturnType<typeof googleApi>; plan: GcpSetupPlan; lines: string[]; sleep: (ms: number) => Promise<void>; request: Request }

/** Creates the project and links billing. */
async function project({ call, plan, lines, sleep }: Ctx): Promise<void> {
  if (plan.createProject) {
    try {
      const op = await call<{ name: string; done?: boolean }>("POST", `${CRM}/v3/projects`, { projectId: plan.project, displayName: plan.project });
      await waitFor(call, op, `${CRM}/v3`, sleep, `create project ${plan.project}`);
      lines.push(`Created the project ${plan.project}.`);
    } catch (err) {
      if (err instanceof GoogleError && err.status === 409) throw new SpecError(`The project id '${plan.project}' is taken by someone else: ids are global. Plan again with another project.`);
      throw err;
    }
  }
  if (plan.linkBilling) {
    await call("PUT", `${BILLING}/projects/${plan.project}/billingInfo`, { billingAccountName: plan.linkBilling });
    lines.push(`Linked billing account ${plan.linkBilling.replace("billingAccounts/", "")}.`);
  }
}

async function apis({ call, plan, lines, sleep }: Ctx): Promise<void> {
  if (!plan.apis.length) return;
  const op = await call<{ name: string; done?: boolean }>("POST", `${USAGE}/projects/${plan.project}/services:batchEnable`, { serviceIds: plan.apis });
  await waitFor(call, op, USAGE, sleep, "enable the APIs");
  lines.push(`Enabled ${plan.apis.join(", ")}.`);
}

/** Enabling Compute makes the network 'default' unless the organization forbids it. */
async function network({ call, plan, lines, sleep }: Ctx): Promise<void> {
  if (await call.soft(`${COMPUTE}/projects/${plan.project}/global/networks/default`)) return;
  const op = await call<{ selfLink: string; status: string }>("POST", `${COMPUTE}/projects/${plan.project}/global/networks`, { name: "default", autoCreateSubnetworks: true });
  await waitFor(call, op, "", sleep, "create the network 'default'");
  lines.push("Created the network 'default'.");
}

/** What is done to the custom role, as the plan says it and as the result does. */
const ROLE_VERB = {
  create: ["Creates", "Created"],
  undelete: ["Brings back (it was deleted)", "Brought back"],
  update: ["Adds the permissions it lacks to", "Added the permissions it lacked to"],
} as const;

async function customRole({ call, plan, lines }: Ctx): Promise<void> {
  if (!plan.role) return;
  const r = GCP_FIREWALL_ROLE;
  const role = { title: r.title, description: "Lets the stardust autoscaler change the addresses in the firewall rules and in the access policy of the API; it cannot create or delete them.", includedPermissions: r.permissions, stage: "GA" };
  if (plan.role !== "create") {
    if (plan.role === "undelete") await call("POST", `${IAM}/projects/${plan.project}/roles/${r.id}:undelete`, {});
    await call("PATCH", `${IAM}/projects/${plan.project}/roles/${r.id}?updateMask=includedPermissions`, role);
  } else await call("POST", `${IAM}/projects/${plan.project}/roles`, { roleId: r.id, role });
  lines.push(`${ROLE_VERB[plan.role][1]} the custom role ${r.id}.`);
}

/** Adds the roles to the project's policy, again if someone else changed it meanwhile or the account is not seen yet. */
/** The project's policy with each account's roles added; what was there stays. */
function withRoles(policy: Policy, accounts: GcpAccount[]): Policy {
  const bindings = policy.bindings ?? [];
  const add = (email: string, role: string) => {
    const b = bindings.find((x) => x.role === role && !x.condition);
    if (b) b.members = [...(b.members ?? []), `serviceAccount:${email}`];
    else bindings.push({ role, members: [`serviceAccount:${email}`] });
  };
  for (const a of accounts) a.roles.filter((r) => !hasRole(policy, a.email, r)).forEach((r) => add(a.email, r));
  return { ...policy, bindings, version: 3 };
}

// 409: the policy changed meanwhile. 400: a new account or role Google does not see yet.
const retryable = (err: unknown) => err instanceof GoogleError && (err.status === 409 || err.status === 400);

async function grant({ call, plan, sleep }: Ctx): Promise<void> {
  const url = `${CRM}/v1/projects/${plan.project}`;
  for (let i = 0; ; i++) {
    const policy = await call<Policy>("POST", `${url}:getIamPolicy`, { options: { requestedPolicyVersion: 3 } });
    try {
      await call("POST", `${url}:setIamPolicy`, { policy: withRoles(policy, plan.accounts) });
      return;
    } catch (err) {
      if (i >= 11 || !retryable(err)) throw err;
      await sleep(10_000);
    }
  }
}

const NO_KEYS = "The organization of this project forbids service account keys (constraint iam.disableServiceAccountKeyCreation, on by default in organizations created since 2024). An organization policy administrator can turn it off for this project; until then the keys cannot be made.";

async function accounts(ctx: Ctx): Promise<Record<string, string>> {
  const { call, plan, lines } = ctx;
  for (const a of plan.accounts.filter((x) => !x.exists)) {
    await call("POST", `${IAM}/projects/${plan.project}/serviceAccounts`, { accountId: a.id, serviceAccount: { displayName: a.id, description: `stardust: ${a.variable}` } });
    lines.push(`Created the service account ${a.email}.`);
  }
  if (plan.accounts.some((a) => a.missing.length)) {
    await grant(ctx);
    lines.push(`Granted the roles of ${plan.accounts.filter((a) => a.missing.length).map((a) => a.id).join(", ")}.`);
  }
  const values: Record<string, string> = {};
  for (const a of plan.accounts) {
    try {
      const key = await call<{ privateKeyData: string }>("POST", `${IAM}/projects/${plan.project}/serviceAccounts/${a.email}/keys`, {});
      values[a.variable] = Buffer.from(key.privateKeyData, "base64").toString("utf8");
    } catch (err) {
      if (err instanceof GoogleError && /disableServiceAccountKeyCreation|not allowed/i.test(err.text)) throw new SpecError(NO_KEYS);
      throw err;
    }
  }
  if (plan.accounts.length) lines.push(`Made a key for ${plan.accounts.map((a) => a.variable).join(", ")}.`);
  await keysWork(ctx, values);
  return values;
}

/** A new key is refused for a few seconds (seen on 2026-12-08: check failed right after); waits until each works. */
async function keysWork({ lines, sleep, request }: Ctx, values: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(values)) {
    const key = parseServiceAccount(text);
    if (typeof key === "string") continue;
    let works = false;
    for (let i = 0; i < 12 && !works; i++) {
      works = await googleToken(key, request).then(() => true, () => false);
      if (!works) await sleep(5_000);
    }
    if (!works) lines.push(`Google did not accept the new key of ${name} within a minute; if check says so, wait a minute and call it again.`);
  }
}

/** Downloads the image from the Talos factory, uploads it to a temporary bucket and imports it. */
async function image({ call, plan, lines, sleep }: Ctx, spec: Spec, token: string, request: Request): Promise<void> {
  if (!plan.image) return;
  const bucket = `${plan.project}-talos-${randomBytes(2).toString("hex")}`;
  const object = "gcp-amd64.raw.tar.gz";
  const file = path.join(os.tmpdir(), `stardust-${bucket}.tar.gz`);
  const res = await request(await gcpImageUrl(spec.talosVersion ?? CATALOG.talosVersion, request));
  if (!res.ok) throw new SpecError(`The Talos image factory answered HTTP ${res.status} for the Google Cloud image.`);
  await Bun.write(file, res);
  await call("POST", `${STORAGE_API}/storage/v1/b?project=${plan.project}`, { name: bucket, location: spec.region });
  try {
    const up = await request(`${STORAGE_API}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${object}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/gzip" }, body: Bun.file(file) });
    if (!up.ok) throw new GoogleError(up.status, await up.text(), "the upload of the Talos image");
    const op = await call<{ selfLink: string; status: string }>("POST", `${COMPUTE}/projects/${plan.project}/global/images`, {
      name: plan.image, rawDisk: { source: `${STORAGE_API}/${bucket}/${object}` }, guestOsFeatures: [{ type: "VIRTIO_SCSI_MULTIQUEUE" }],
    });
    await waitFor(call, op, "", sleep, `import the image ${plan.image}`);
    lines.push(`Uploaded the Talos image ${plan.image}.`);
  } finally {
    await call("DELETE", `${STORAGE_API}/storage/v1/b/${bucket}/o/${object}`).catch(() => undefined);
    await call("DELETE", `${STORAGE_API}/storage/v1/b/${bucket}`).catch(() => lines.push(`Could not delete the temporary bucket ${bucket}; delete it at https://console.cloud.google.com/storage.`));
    await rm(file, { force: true });
  }
}

/** Does what planGcpSetup says and returns the values to keep. The caller saves them; they are never printed. */
export async function runGcpSetup(spec: Spec, dir: string, given: GcpChoice = {}, env: Env = process.env, request: Request = fetch, token = () => gcloudToken(env), sleep = sleepMs): Promise<{ values: Record<string, string>; lines: string[] }> {
  const plan = await planGcpSetup(spec, dir, given, env, request, token);
  const access = token();
  const ctx: Ctx = { call: googleApi(access, request), plan, lines: [], sleep, request };
  await project(ctx);
  await apis(ctx);
  await network(ctx);
  await customRole(ctx);
  const values = await accounts(ctx);
  await image(ctx, spec, access, request);
  const { lines } = ctx;
  if (plan.sets.includes("GOOGLE_PROJECT")) values.GOOGLE_PROJECT = plan.project;
  return { values, lines };
}
