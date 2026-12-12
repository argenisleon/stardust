import { AUTOSCALER_TOKEN, DEPLOY_CREDENTIAL } from "./autoscaler.js";
import { callerArn, deployKey, missingEc2Actions, parseAwsKey, type AwsKey } from "./aws.js";
import { compile } from "./compile.js";
import { digitalOcean } from "./digitalocean-api.js";
import { googleToken, parseServiceAccount } from "./google.js";
import { resolveDigest } from "./registry.js";
import type { Cache } from "./cache/spec.js";
import { cacheRequirements, requirements, witnessRequirements, type Requirement } from "./requirements.js";
import { listFolders } from "./s3.js";
import type { Spec } from "./spec.js";
import { compileWitness } from "./witness/compile.js";
import type { Witness } from "./witness/spec.js";

/**
 * Tries each credential a spec needs against its provider, only reading, so
 * nothing is created and nothing costs money (docs/user-flow.md). Says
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

const CHECK_MS = 20_000;
const timeout = () => AbortSignal.timeout(CHECK_MS);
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
  return (await digitalOcean(token, request, CHECK_MS)("GET", `/${path}`)).status;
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
  const deploy = DEPLOY_CREDENTIAL[c.spec.provider];
  if (token === c.env[deploy]?.trim()) return result("STARDUST_CSI_TOKEN", "failed", `It is the same as ${deploy}. It is kept in the cluster, so it must be limited to volumes.`);
  if (c.spec.provider === "vultr") return checkVultrVolumes(token, c.request);
  if (c.spec.provider === "gcp") return checkGooglePermissions("STARDUST_CSI_TOKEN", token, GCP_DISK_PERMISSIONS, c.env, c.request);
  if (c.spec.provider === "aws") return checkAwsVolumes(token, c);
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
// creates addresses and updates the rules too (seen on 2026-12-07), without creating or deleting rules.
const AUTOSCALER_CHANGES = ["google_compute_instance", "google_compute_instance_group", "google_compute_address"];
const AUTOSCALER_UPDATES = ["google_compute_firewall", "google_compute_security_policy"];
const autoscalerAsks = (resource: string, permission: string) =>
  AUTOSCALER_CHANGES.includes(resource) || permission.endsWith(".get") ||
  // Attaching the policy to the load balancer (use, setSecurityPolicy) is the deployment's, done once.
  (AUTOSCALER_UPDATES.includes(resource) && !/\.(create|delete|use|setSecurityPolicy)$/.test(permission));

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
      return checkGoogle(AUTOSCALER_TOKEN, token, spec, env, request, autoscalerAsks);
    case "aws": {
      const key = parseAwsKey(token);
      return typeof key === "string" ? result(AUTOSCALER_TOKEN, "failed", key) : checkAws(AUTOSCALER_TOKEN, key, spec.region, request, true);
    }
  }
}

/**
 * EC2 calls asked with DryRun, which say whether the key may make them without doing anything. A key that
 * may create a network has more than the autoscaler needs.
 */
const AWS_DRY_RUNS = { AllocateAddress: { Domain: "vpc" }, DescribeInstances: {} };
const AWS_BEYOND_AUTOSCALER = { CreateVpc: { CidrBlock: "10.0.0.0/16" } };

/** An AWS key: whether AWS knows it, whose it is, and what DryRun says it may do. */
async function checkAws(name: string, key: AwsKey, region: string, request: Fetch, inCluster = false): Promise<CheckResult> {
  const who = await callerArn(key, region, request);
  if (who.error) return result(name, "failed", who.error);
  if (who.arn?.endsWith(":root")) return result(name, "failed", "It is the key of the root user of the account, which can do everything: create an IAM user for stardust with only the actions requirements lists, and use its key.");
  const missing = await missingEc2Actions(key, region, inCluster ? AWS_DRY_RUNS : { ...AWS_DRY_RUNS, ...AWS_BEYOND_AUTOSCALER }, request);
  if (missing.length) return result(name, "failed", `${who.arn} may not ${missing.join(", ")}. Attach to it a policy with the actions requirements lists.`);
  if (inCluster && !(await missingEc2Actions(key, region, AWS_BEYOND_AUTOSCALER, request)).length) {
    return result(name, "warning", `${who.arn} is valid, but it may also create networks, which the autoscaler never does: give its user only the actions requirements lists.`);
  }
  return result(name, "ok", `${who.arn} is valid and may make the calls tried without creating anything. AWS cannot tell every action of a policy from outside it; apply tells the rest.`);
}

/** What the disk driver does, asked with DryRun; a disk key that may create networks has too much. */
const AWS_DISK_DRY_RUNS = { CreateVolume: { AvailabilityZone: "us-east-1a", Size: "1" }, DescribeVolumes: {} };

async function checkAwsVolumes(token: string, c: Ctx): Promise<CheckResult> {
  const name = "STARDUST_CSI_TOKEN";
  const key = parseAwsKey(token);
  if (typeof key === "string") return result(name, "failed", key);
  if (key.id === c.env.AWS_ACCESS_KEY_ID?.trim()) return result(name, "failed", "It is the key of AWS_ACCESS_KEY_ID. It is kept in the cluster, so it must be the key of another IAM user, limited to volumes.");
  const who = await callerArn(key, c.spec.region, c.request);
  if (who.error) return result(name, "failed", who.error);
  const zone = `${c.spec.region}a`;
  const missing = await missingEc2Actions(key, c.spec.region, { ...AWS_DISK_DRY_RUNS, CreateVolume: { AvailabilityZone: zone, Size: "1" } }, c.request);
  if (missing.length) return result(name, "failed", `${who.arn} may not ${missing.join(", ")}. Attach to it a policy with the actions requirements lists.`);
  if (!(await missingEc2Actions(key, c.spec.region, AWS_BEYOND_AUTOSCALER, c.request)).length) return result(name, "warning", `${who.arn} is valid, but it may also create networks, which the disk driver never does: give its user only the actions requirements lists.`);
  return result(name, "ok", `${who.arn} is valid and may create disks (tried with DryRun, nothing created).`);
}

/** The key of the deployment, from AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY. */
function checkAwsDeploy(c: Ctx): Promise<CheckResult> {
  const key = deployKey(c.env)!;
  if (/^(AKIA|ASIA)/.test(key.id)) return checkAws("AWS_ACCESS_KEY_ID", key, c.spec.region, c.request);
  return Promise.resolve(result("AWS_ACCESS_KEY_ID", "failed", "It is not an AWS access key id (it starts with AKIA): copy it again from the IAM user."));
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
  google_compute_security_policy: ["compute.securityPolicies.create", "compute.securityPolicies.get", "compute.securityPolicies.delete", "compute.securityPolicies.update", "compute.securityPolicies.use", "compute.backendServices.setSecurityPolicy"],
  google_compute_health_check: ["compute.healthChecks.create", "compute.healthChecks.get", "compute.healthChecks.delete", "compute.healthChecks.useReadOnly"],
  google_compute_target_tcp_proxy: ["compute.targetTcpProxies.create", "compute.targetTcpProxies.get", "compute.targetTcpProxies.delete", "compute.targetTcpProxies.use"],
  // A witness's own network and the disk of its metrics (witness/machines.ts).
  google_compute_network: ["compute.networks.create", "compute.networks.get", "compute.networks.delete"],
  google_compute_subnetwork: ["compute.subnetworks.create", "compute.subnetworks.get", "compute.subnetworks.delete", "compute.subnetworks.use", "compute.subnetworks.useExternalIp"],
  google_compute_disk: ["compute.disks.create", "compute.disks.get", "compute.disks.delete", "compute.disks.resize", "compute.disks.use", "compute.instances.attachDisk"],
};

/** What the witness's resources on Google Cloud use: tried on its project like a cluster's. */
const witnessGooglePermissions = (w: Witness): string[] =>
  [...new Set(Object.keys((compileWitness(w).resource ?? {}) as object).flatMap((r) => GCP_PERMISSIONS[r] ?? []))];

/** `asks`: whether the token needs a permission of a resource (the autoscaler only reads most of them). */
function checkGoogle(name: string, keyText: string, spec: Spec, env: Env, request: Fetch, asks: (resource: string, permission: string) => boolean = () => true): Promise<CheckResult> {
  const resources = Object.keys(compile(spec).resource ?? {});
  const wanted = [...new Set(resources.flatMap((r) => (GCP_PERMISSIONS[r] ?? []).filter((p) => asks(r, p))))];
  return checkGooglePermissions(name, keyText, wanted, env, request);
}

/** What the disk driver of Google Cloud calls: create, attach, grow and delete disks, and wait for each change. */
const GCP_DISK_PERMISSIONS = [
  "compute.disks.create", "compute.disks.get", "compute.disks.list", "compute.disks.delete", "compute.disks.resize", "compute.disks.use",
  "compute.instances.get", "compute.instances.list", "compute.instances.attachDisk", "compute.instances.detachDisk",
  "compute.zoneOperations.get",
];

async function checkGooglePermissions(name: string, keyText: string, wanted: string[], env: Env, request: Fetch): Promise<CheckResult> {
  const key = parseServiceAccount(keyText);
  if (typeof key === "string") return result(name, "failed", key);
  const project = env.GOOGLE_PROJECT?.trim() || key.project_id;
  if (!project) return result(name, "failed", "GOOGLE_PROJECT is not set.");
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
  return result(name, "ok", `${key.client_email} has every permission this spec uses on project '${project}', including creating and deleting.`);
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
  // Docker Hub is never sent the token, so only an image in ghcr.io tries it.
  const image = (spec.apps!.find((a) => a.image.startsWith("ghcr.io/")) ?? spec.apps![0]!).image;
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
  { name: "AWS_ACCESS_KEY_ID", needs: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"], run: checkAwsDeploy },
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
  return "kind" in h ? checkToken(cacheRequirements(h), h.provider, env, request) : checkWitnessCredentials(h, env, request);
}

/** The witness's token (witness/), with the permissions witnessRequirements lists, and what is missing. */
export function checkWitnessCredentials(w: Witness, env: Env = process.env, request: Fetch = fetch): Promise<CheckResult[]> {
  return checkToken(witnessRequirements(w), w.provider, env, request, w.provider === "gcp" ? witnessGooglePermissions(w) : []);
}

/** The provider's token, tried: with its scopes on DigitalOcean, with the permissions `google` lists on Google Cloud. */
function tryToken(provider: Witness["provider"], token: Requirement, value: string, env: Env, request: Fetch, google: string[]): Promise<CheckResult> {
  switch (provider) {
    case "digitalocean":
      return checkDigitalOcean(token.name, value, token.permissions, request);
    case "hetzner":
      return checkHetzner(token.name, value, request);
    case "gcp":
      return checkGooglePermissions(token.name, value, google, env, request);
    default:
      return checkVultr(token.name, value, request);
  }
}

/** The first of the list is the provider's token: tried with its permissions. The rest are only looked for. */
async function checkToken(list: Requirement[], provider: Witness["provider"], env: Env, request: Fetch, google: string[] = []): Promise<CheckResult[]> {
  const token = list[0]!;
  const results: CheckResult[] = [];
  if (set(env, token.name)) {
    const value = env[token.name]!.trim();
    try {
      results.push(await tryToken(provider, token, value, env, request, google));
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
  lines.push("", bad ? `${bad} of these would make the deployment fail.` : "Nothing found that would make the deployment fail.");
  return lines.join("\n");
}
