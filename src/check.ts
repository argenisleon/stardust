import { createSign } from "node:crypto";
import { AUTOSCALER_TOKEN, DEPLOY_CREDENTIAL } from "./autoscaler.js";
import { compile } from "./compile.js";
import { resolveDigest } from "./registry.js";
import type { Cache } from "./cache/spec.js";
import { cacheRequirements, requirements, witnessRequirements, type Requirement } from "./requirements.js";
import { listFolders } from "./s3.js";
import type { Spec } from "./spec.js";
import type { Witness } from "./witness/spec.js";

/**
 * Tries each credential a spec needs against its provider, only reading, so
 * nothing is created and nothing costs money (docs/flujo-usuario.md). Says
 * whether each is valid, which permissions it lacks and, where the provider
 * lets it be seen, which ones it has beyond what the spec needs.
 */

type Env = Record<string, string | undefined>;
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface CheckResult {
  name: string;
  status: "ok" | "warning" | "failed" | "missing";
  detail: string;
}

const timeout = () => AbortSignal.timeout(20_000);
const result = (name: string, status: CheckResult["status"], detail: string): CheckResult => ({ name, status, detail });

/** DigitalOcean endpoints that answer 403 without the read permission of their scope. */
const DO_READS: Record<string, string> = {
  account: "account",
  droplet: "droplets?per_page=1",
  firewall: "firewalls?per_page=1",
  load_balancer: "load_balancers?per_page=1",
  tag: "tags?per_page=1",
  image: "images?private=true&per_page=1",
  ssh_key: "account/keys?per_page=1",
  regions: "regions?per_page=1",
  sizes: "sizes?per_page=1",
  vpc: "vpcs?per_page=1",
  block_storage: "volumes?per_page=1",
  actions: "actions?per_page=1",
  reserved_ip: "reserved_ips?per_page=1",
};

/** Scopes no spec needs: a token that reads them has more than a cluster requires. */
const DO_EXTRA: Record<string, string> = {
  domain: "domains?per_page=1",
  database: "databases",
  kubernetes: "kubernetes/clusters?per_page=1",
  app: "apps?per_page=1",
  billing: "customers/my/balance",
};

/** Seen in the DigitalOcean test of 2026-12-06: a volumes token with droplet: read could read these too. */
const IMPLIED_BY_DROPLET = ["image", "regions", "sizes"];

const scopesOf = (permissions: string[]) => permissions.map((p) => p.split(":")[0]!.trim());

async function doStatus(token: string, path: string, request: Fetch): Promise<number> {
  const res = await request(`https://api.digitalocean.com/v2/${path}`, { headers: { authorization: `Bearer ${token}` }, signal: timeout() });
  return res.status;
}

/** The read permissions the spec uses that the token lacks. 403 on account is only a lack when the spec uses it. */
async function missingReads(token: string, permissions: string[], accountStatus: number, request: Fetch): Promise<string[]> {
  const missing: string[] = [];
  for (const scope of scopesOf(permissions).filter((s) => s in DO_READS)) {
    const status = scope === "account" ? accountStatus : await doStatus(token, DO_READS[scope]!, request);
    if (status === 403) missing.push(`${scope}: read`);
  }
  return missing;
}

/**
 * What it reads beyond the spec. `inCluster`: the token is kept inside the
 * cluster, so any read it does not need counts, not only the scopes no cluster needs.
 */
async function extraReads(token: string, permissions: string[], inCluster: boolean, request: Fetch): Promise<string[]> {
  const needed = new Set(scopesOf(permissions));
  // DigitalOcean grants these reads along with droplet: read, though the token does not list them.
  const implied = needed.has("droplet") ? IMPLIED_BY_DROPLET : [];
  const unneeded = inCluster ? Object.entries(DO_READS).filter(([scope]) => !needed.has(scope) && !implied.includes(scope)) : [];
  const extra: string[] = [];
  for (const [scope, path] of [...Object.entries(DO_EXTRA), ...unneeded]) if ((await doStatus(token, path, request)) === 200) extra.push(scope);
  return extra;
}

const DO_WRITES = "Create and delete permissions cannot be checked without creating something; apply will tell.";

async function checkDigitalOcean(name: string, token: string, permissions: string[], request: Fetch, inCluster = false): Promise<CheckResult> {
  // 401 is a token DigitalOcean does not know; 403 on account, a valid token without that scope.
  const account = await doStatus(token, "account", request);
  if (account === 401) return result(name, "failed", "DigitalOcean does not accept this token: it was deleted, expired or mistyped.");
  const missing = await missingReads(token, permissions, account, request);
  if (missing.length) return result(name, "failed", `It lacks ${missing.join(", ")}. Create the token again with the permissions requirements lists.`);
  const extra = await extraReads(token, permissions, inCluster, request);
  if (extra.length) return result(name, "warning", `Valid, but it can also read ${extra.join(", ")}, which this cluster does not need: create it with Custom Scopes, not Full Access. ${DO_WRITES}`);
  return result(name, "ok", `Valid, and it can read what this cluster needs. ${DO_WRITES}`);
}

async function checkVolumesToken(c: Ctx): Promise<CheckResult> {
  const token = c.env.STARDUST_CSI_TOKEN!.trim();
  const deploy = c.spec.provider === "vultr" ? "VULTR_API_KEY" : "DIGITALOCEAN_TOKEN";
  if (token === c.env[deploy]?.trim()) return result("STARDUST_CSI_TOKEN", "failed", `It is the same as ${deploy}. It is kept in the cluster, so it must be limited to volumes.`);
  if (c.spec.provider === "vultr") return checkVultrVolumes(token, c.request);
  return checkDigitalOcean("STARDUST_CSI_TOKEN", token, c.perms("STARDUST_CSI_TOKEN"), c.request, true);
}

/**
 * The key of the disk driver of Vultr: it must read the disks, and the file systems too, which the
 * driver lists before creating a disk (without that, claims stay Pending; seen on 2026-12-07).
 */
/**
 * A Vultr key kept in the cluster is allowed from its control plane, not from here (vultr-setup leaves it so):
 * that is not a failure, and it cannot be tried from this computer (seen on 2026-12-07).
 */
const refusedHere = (r: CheckResult) => r.status === "failed" && r.detail.startsWith("Vultr refuses requests from");
const keptInCluster = (name: string) => result(name, "ok", "Vultr accepts this key only from the addresses in its Access Control, and this computer is not one: right for a key kept in the cluster, which its control plane uses. It cannot be tried from here; the control plane must be allowed (vultr-setup, or apply with the setup key, does it).");

async function checkVultrVolumes(token: string, request: Fetch): Promise<CheckResult> {
  const name = "STARDUST_CSI_TOKEN";
  const disks = await checkVultr(name, token, request, "blocks");
  if (refusedHere(disks)) return keptInCluster(name);
  if (disks.status === "failed") return disks;
  const vfs = await request("https://api.vultr.com/v2/vfs?per_page=1", { headers: { authorization: `Bearer ${token}` }, signal: timeout() });
  if (vfs.status === 401) return result(name, "failed", await vultrRefusal(vfs));
  if (!vfs.ok) return result(name, "failed", `It cannot list the file systems (VFS) of Vultr (HTTP ${vfs.status}), which the disk driver does before creating a disk: add VFS list and read to the permissions of its user.`);
  return disks;
}

// Each node has its own reserved address, and the firewall rules list every node's address, so the autoscaler
// creates addresses and updates the rules too (seen on 2026-12-07).
const AUTOSCALER_CHANGES = ["google_compute_instance", "google_compute_instance_group", "google_compute_address", "google_compute_firewall"];

/** The autoscaler token is kept in the cluster: its own, and nothing beyond what it needs. */
async function checkAutoscalerToken(spec: Spec, env: Env, permissions: string[], request: Fetch): Promise<CheckResult> {
  const token = env[AUTOSCALER_TOKEN]!.trim();
  const deploy = DEPLOY_CREDENTIAL[spec.provider];
  if (token === env[deploy]?.trim()) return result(AUTOSCALER_TOKEN, "failed", `It is the same as ${deploy}. It is kept in the cluster, so it must be a token of its own.`);
  switch (spec.provider) {
    case "digitalocean":
      return checkDigitalOcean(AUTOSCALER_TOKEN, token, permissions, request, true);
    case "hetzner":
      return checkHetzner(AUTOSCALER_TOKEN, token, request);
    case "vultr": {
      const own = await checkVultr(AUTOSCALER_TOKEN, token, request);
      return refusedHere(own) ? keptInCluster(AUTOSCALER_TOKEN) : own;
    }
    case "gcp":
      return checkGoogle(AUTOSCALER_TOKEN, token, spec, env, request, (r) => !AUTOSCALER_CHANGES.includes(r));
  }
}

async function checkHetzner(name: string, token: string, request: Fetch): Promise<CheckResult> {
  const res = await request("https://api.hetzner.cloud/v1/servers?per_page=1", { headers: { authorization: `Bearer ${token}` }, signal: timeout() });
  if (res.status === 401) return result(name, "failed", "Hetzner does not accept this token.");
  if (!res.ok) return result(name, "failed", `Hetzner answered HTTP ${res.status}.`);
  return result(name, "ok", "Valid. Hetzner does not tell whether it is Read & Write without writing; apply will tell.");
}

/** Vultr permissions that no cluster needs. */
const VULTR_RISKY = ["manage_users", "billing", "dns", "support"];

/** Why Vultr answered 401: the key itself, or the address the request came from, which it names. */
async function vultrRefusal(res: Response): Promise<string> {
  const address = /Unauthorized IP address: ([0-9a-f.:]+)/i.exec(await res.text().catch(() => ""))?.[1];
  return address
    ? `Vultr refuses requests from ${address}: add it to Access Control of the user of this key. A connection that leaves through several addresses needs each of them there.`
    : "Vultr does not accept this key, or not from this address (Access Control).";
}

/**
 * A key whose user cannot read the account, as one limited to what requirements lists cannot (seen on
 * 2026-12-07): it is valid when it can read what it is for.
 */
async function checkLimitedVultr(name: string, token: string, reads: string, request: Fetch): Promise<CheckResult> {
  const res = await request(`https://api.vultr.com/v2/${reads}?per_page=1`, { headers: { authorization: `Bearer ${token}` }, signal: timeout() });
  if (res.status === 401) return result(name, "failed", await vultrRefusal(res));
  if (!res.ok) return result(name, "failed", `Vultr accepts this key, but its user cannot read ${reads} (HTTP ${res.status}): give it the permissions requirements lists.`);
  return result(name, "ok", `Valid, and it can read ${reads}. Its user cannot read the account, so what else it may do cannot be listed.`);
}

async function checkVultr(name: string, token: string, request: Fetch, reads = "instances"): Promise<CheckResult> {
  const res = await request("https://api.vultr.com/v2/account", { headers: { authorization: `Bearer ${token}` }, signal: timeout() });
  if (res.status === 401) return result(name, "failed", await vultrRefusal(res));
  if (res.status === 403) return checkLimitedVultr(name, token, reads, request);
  if (!res.ok) return result(name, "failed", `Vultr answered HTTP ${res.status}.`);
  const acls: string[] = ((await res.json()) as { account?: { acls?: string[] } }).account?.acls ?? [];
  const risky = acls.filter((a) => VULTR_RISKY.includes(a));
  if (risky.length) return result(name, "warning", `Valid, but its user can also manage ${risky.join(", ")}: give the user of stardust only the permissions requirements lists.`);
  return result(name, "ok", `Valid${acls.length ? `; its user has: ${acls.join(", ")}` : ""}.`);
}

/** The Google Cloud permissions each OpenTofu resource uses. */
const GCP_PERMISSIONS: Record<string, string[]> = {
  google_compute_instance: ["compute.instances.create", "compute.instances.get", "compute.instances.delete", "compute.instances.setMetadata", "compute.instances.setTags", "compute.disks.create", "compute.subnetworks.use", "compute.subnetworks.useExternalIp"],
  google_compute_instance_group: ["compute.instanceGroups.create", "compute.instanceGroups.get", "compute.instanceGroups.delete", "compute.instanceGroups.update"],
  google_compute_firewall: ["compute.firewalls.create", "compute.firewalls.get", "compute.firewalls.delete", "compute.firewalls.update", "compute.networks.updatePolicy"],
  google_compute_address: ["compute.addresses.create", "compute.addresses.get", "compute.addresses.delete", "compute.addresses.use"],
  google_compute_global_address: ["compute.globalAddresses.create", "compute.globalAddresses.get", "compute.globalAddresses.delete", "compute.globalAddresses.use"],
  google_compute_global_forwarding_rule: ["compute.globalForwardingRules.create", "compute.globalForwardingRules.get", "compute.globalForwardingRules.delete"],
  google_compute_backend_service: ["compute.backendServices.create", "compute.backendServices.get", "compute.backendServices.delete", "compute.backendServices.update", "compute.backendServices.use"],
  google_compute_health_check: ["compute.healthChecks.create", "compute.healthChecks.get", "compute.healthChecks.delete", "compute.healthChecks.useReadOnly"],
  google_compute_target_tcp_proxy: ["compute.targetTcpProxies.create", "compute.targetTcpProxies.get", "compute.targetTcpProxies.delete", "compute.targetTcpProxies.use"],
};

interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** An access token for the service account (OAuth 2.0 JWT bearer grant). */
async function googleToken(key: ServiceAccount, request: Fetch): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = key.token_uri ?? "https://oauth2.googleapis.com/token";
  const claims = { iss: key.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: tokenUri, iat: now, exp: now + 600 };
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key);
  const res = await request(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(signature)}` }).toString(),
    signal: timeout(),
  });
  if (!res.ok) throw new Error(`Google does not accept this key (HTTP ${res.status}); it may have been deleted.`);
  return ((await res.json()) as { access_token: string }).access_token;
}

function parseServiceAccount(text: string): ServiceAccount | string {
  try {
    const key = JSON.parse(text) as ServiceAccount & { type?: string };
    if (key.type !== "service_account" || !key.client_email || !key.private_key) return "It is not the JSON key of a service account.";
    return key;
  } catch {
    return "It is not JSON: paste the whole content of the key file.";
  }
}

/** `onlyRead`: resources whose permissions are only read (the autoscaler reads them, never changes them). */
async function checkGoogle(name: string, keyText: string, spec: Spec, env: Env, request: Fetch, onlyRead: (resource: string) => boolean = () => false): Promise<CheckResult> {
  const key = parseServiceAccount(keyText);
  if (typeof key === "string") return result(name, "failed", key);
  const project = env.GOOGLE_PROJECT?.trim() || key.project_id;
  if (!project) return result(name, "failed", "GOOGLE_PROJECT is not set.");
  const resources = Object.keys(compile(spec).resource ?? {});
  const wanted = [...new Set(resources.flatMap((r) => (GCP_PERMISSIONS[r] ?? []).filter((p) => !onlyRead(r) || p.endsWith(".get"))))];
  const token = await googleToken(key, request);
  const res = await request(`https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(project)}:testIamPermissions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ permissions: wanted }),
    signal: timeout(),
  });
  if (!res.ok) return result(name, "failed", `Google answered HTTP ${res.status} for project '${project}': check GOOGLE_PROJECT and that the Cloud Resource Manager API is enabled.`);
  const granted = new Set(((await res.json()) as { permissions?: string[] }).permissions ?? []);
  const missing = wanted.filter((p) => !granted.has(p));
  if (missing.length) return result(name, "failed", `${key.client_email} lacks ${missing.join(", ")} on project '${project}'. Grant it the roles requirements lists.`);
  return result(name, "ok", `${key.client_email} has every permission this cluster uses on project '${project}', including creating and deleting.`);
}

async function checkBackups(env: Env, request: Fetch): Promise<CheckResult> {
  const name = "STARDUST_BACKUP_ACCESS_KEY";
  const config = { endpoint: env.STARDUST_BACKUP_ENDPOINT!, bucket: env.STARDUST_BACKUP_BUCKET!, accessKey: env.STARDUST_BACKUP_ACCESS_KEY!, secretKey: env.STARDUST_BACKUP_SECRET_KEY!, region: env.STARDUST_BACKUP_REGION };
  try {
    await listFolders(config, "", request as typeof fetch);
    return result(name, "ok", `It can read bucket '${config.bucket}'. Writing is not tried, so nothing is left in it.`);
  } catch (err) {
    return result(name, "failed", `It cannot read bucket '${config.bucket}' at ${config.endpoint}: ${(err as Error).message.split("\n")[0]}`);
  }
}

async function checkRegistry(spec: Spec, env: Env, request: Fetch): Promise<CheckResult> {
  const image = spec.apps![0]!.image;
  try {
    await resolveDigest(image, { username: env.STARDUST_REGISTRY_USER!, password: env.STARDUST_REGISTRY_TOKEN! }, request);
    return result("STARDUST_REGISTRY_TOKEN", "ok", `It can pull ${image}.`);
  } catch (err) {
    return result("STARDUST_REGISTRY_TOKEN", "failed", `It cannot pull ${image}: ${(err as Error).message.split("\n")[0]}`);
  }
}

/** Cloudflare: the token is active and reaches the account. Its permissions cannot be listed with it. */
async function checkCloudflare(env: Env, request: Fetch): Promise<CheckResult> {
  const name = "STARDUST_CLOUDFLARE_TOKEN";
  const headers = { authorization: `Bearer ${env[name]!.trim()}` };
  const account = env.STARDUST_CLOUDFLARE_ACCOUNT?.trim() ?? "";
  // A user token is verified at /user, an account token (as cloudflare_setup creates) at its account.
  const active = async (path: string) => {
    const verify = await request(`https://api.cloudflare.com/client/v4${path}/tokens/verify`, { headers, signal: timeout() });
    const body = (await verify.json().catch(() => ({}))) as { result?: { status?: string } };
    return verify.ok && body.result?.status === "active";
  };
  if (!(await active("/user")) && !(await active(`/accounts/${account}`))) return result(name, "failed", "Cloudflare does not accept this token: it was deleted, expired, disabled or mistyped, or it is an account token of another account.");
  const res = await request(`https://api.cloudflare.com/client/v4/accounts/${account}`, { headers, signal: timeout() });
  if (!res.ok) return result(name, "failed", `It is active but does not reach account ${account}: wrong account id, or the token is of another account.`);
  return result(name, "ok", "Active, and it reaches the account. Cloudflare does not show a token's permissions to the token itself; apply will tell.");
}

const set = (env: Env, name: string) => !!env[name]?.trim();
const BACKUP_VARS = ["STARDUST_BACKUP_ENDPOINT", "STARDUST_BACKUP_BUCKET", "STARDUST_BACKUP_ACCESS_KEY", "STARDUST_BACKUP_SECRET_KEY"];

interface Ctx {
  spec: Spec;
  env: Env;
  request: Fetch;
  perms: (name: string) => string[];
}

/** Each check runs when the spec uses its credential and the variables it needs are set. */
const CHECKS: Array<{ name: string; needs: string[]; run: (c: Ctx) => Promise<CheckResult> }> = [
  { name: "DIGITALOCEAN_TOKEN", needs: ["DIGITALOCEAN_TOKEN"], run: (c) => checkDigitalOcean("DIGITALOCEAN_TOKEN", c.env.DIGITALOCEAN_TOKEN!, c.perms("DIGITALOCEAN_TOKEN"), c.request) },
  { name: "STARDUST_CSI_TOKEN", needs: ["STARDUST_CSI_TOKEN"], run: (c) => checkVolumesToken(c) },
  { name: "HCLOUD_TOKEN", needs: ["HCLOUD_TOKEN"], run: (c) => checkHetzner("HCLOUD_TOKEN", c.env.HCLOUD_TOKEN!, c.request) },
  { name: "VULTR_API_KEY", needs: ["VULTR_API_KEY"], run: (c) => checkVultr("VULTR_API_KEY", c.env.VULTR_API_KEY!, c.request) },
  { name: "GOOGLE_CREDENTIALS", needs: ["GOOGLE_CREDENTIALS"], run: (c) => checkGoogle("GOOGLE_CREDENTIALS", c.env.GOOGLE_CREDENTIALS!, c.spec, c.env, c.request) },
  { name: AUTOSCALER_TOKEN, needs: [AUTOSCALER_TOKEN], run: (c) => checkAutoscalerToken(c.spec, c.env, c.perms(AUTOSCALER_TOKEN), c.request) },
  { name: "STARDUST_BACKUP_ACCESS_KEY", needs: BACKUP_VARS, run: (c) => checkBackups(c.env, c.request) },
  { name: "STARDUST_CLOUDFLARE_TOKEN", needs: ["STARDUST_CLOUDFLARE_TOKEN", "STARDUST_CLOUDFLARE_ACCOUNT"], run: (c) => checkCloudflare(c.env, c.request) },
  { name: "STARDUST_REGISTRY_TOKEN", needs: ["STARDUST_REGISTRY_TOKEN", "STARDUST_REGISTRY_USER"], run: (c) => checkRegistry(c.spec, c.env, c.request) },
];

export async function checkCredentials(spec: Spec, env: Env = process.env, request: Fetch = fetch): Promise<CheckResult[]> {
  const missing = requirements(spec).filter((r) => !r.optional && !set(env, r.name)).map((r) => result(r.name, "missing", "Not set: enter it with credentials."));
  const results: CheckResult[] = [];
  const list = requirements(spec);
  const ctx: Ctx = { spec, env, request, perms: (name) => list.find((r) => r.name === name)?.permissions ?? [] };
  const used = (c: (typeof CHECKS)[number]) => list.some((r) => r.name === c.name) && c.needs.every((n) => set(env, n));
  for (const check of CHECKS.filter(used)) {
    try {
      results.push(await check.run(ctx));
    } catch (err) {
      results.push(result(check.name, "failed", `Could not check it: ${(err as Error).message}`));
    }
  }
  return [...results, ...missing];
}

/** The credentials of any spec: a cluster's, a witness's or a cache's. */
export function checkHolder(h: Spec | Witness | Cache, env: Env = process.env, request: Fetch = fetch): Promise<CheckResult[]> {
  if ("pools" in h) return checkCredentials(h, env, request);
  return checkToken("kind" in h ? cacheRequirements(h) : witnessRequirements(h), h.provider, env, request);
}

/** The witness's token (witness/), with the permissions witnessRequirements lists, and what is missing. */
export function checkWitnessCredentials(w: Witness, env: Env = process.env, request: Fetch = fetch): Promise<CheckResult[]> {
  return checkToken(witnessRequirements(w), w.provider, env, request);
}

/** The first of the list is the provider's token: tried with its permissions. The rest are only looked for. */
async function checkToken(list: Requirement[], provider: Witness["provider"], env: Env, request: Fetch): Promise<CheckResult[]> {
  const token = list[0]!;
  const results: CheckResult[] = [];
  if (set(env, token.name)) {
    const value = env[token.name]!.trim();
    try {
      results.push(provider === "digitalocean" ? await checkDigitalOcean(token.name, value, token.permissions, request)
        : provider === "hetzner" ? await checkHetzner(token.name, value, request) : await checkVultr(token.name, value, request));
    } catch (err) {
      results.push(result(token.name, "failed", `Could not check it: ${(err as Error).message}`));
    }
  }
  const missing = list.filter((r) => !r.optional && !set(env, r.name)).map((r) => result(r.name, "missing", "Not set."));
  return [...results, ...missing];
}

export function formatChecks(results: CheckResult[]): string {
  const lines = results.map((r) => `${r.name}: ${r.status}. ${r.detail}`);
  const bad = results.filter((r) => r.status === "failed" || r.status === "missing").length;
  lines.push("", bad ? `${bad} credential${bad > 1 ? "s" : ""} would make the deployment fail.` : "Nothing found that would make the deployment fail.");
  return lines.join("\n");
}
