import { createHash, randomBytes } from "node:crypto";
import { cloudflare, CLOUDFLARE, type Call, type Request } from "./cloudflare.js";
import { changeCredentials, credentialsFile } from "./credentials.js";
import { linkedFolder, saveToInfisical } from "./infisical.js";
import { requirements } from "./requirements.js";
import { listFolders } from "./s3.js";
import { PASSWORD_ENV } from "./secrets.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * Creates for a spec the Cloudflare credentials it needs, from one token that
 * may create tokens (docs/tokens.md, "Crear los de Cloudflare"): the token of
 * the monitor and the load balancer, and the R2 bucket of the backups with a
 * key limited to it. Only what is not set yet; never deletes a token.
 */

type Env = Record<string, string | undefined>;

const SETUP_TOKEN_ENV = CLOUDFLARE.setupTokenEnv;
const SETUP_PERMISSIONS = CLOUDFLARE.setupPermissions;
export const DEFAULT_BUCKET = "stardust-backups";
const BACKUP = {
  endpoint: "STARDUST_BACKUP_ENDPOINT",
  bucket: "STARDUST_BACKUP_BUCKET",
  access: "STARDUST_BACKUP_ACCESS_KEY",
  secret: "STARDUST_BACKUP_SECRET_KEY",
  password: "STARDUST_BACKUP_PASSWORD",
};
/** The permission group that reads and writes the objects of a bucket. */
const R2_OBJECTS = "Workers R2 Storage Bucket Item Write";

/** A token stardust would create: its name in Cloudflare and the permissions, as requirements lists them. */
export interface PlannedToken {
  name: string;
  permissions: string[];
  /** Limited to this R2 bucket, for the backups. */
  bucket?: string;
}

export interface SetupPlan {
  account: string;
  tokens: PlannedToken[];
  /** The bucket of the backups, when its key is created. */
  bucket?: { name: string; exists: boolean };
  /** A password for the backups is generated. */
  password: boolean;
  /** Names it would set. */
  sets: string[];
  notes: string[];
}

const set = (env: Env, name: string) => !!env[name]?.trim();
const r2Endpoint = (account: string) => `${account}.r2.cloudflarestorage.com`;

/** The bucket of the backups when stardust can make its key: R2 of this account, or no storage chosen yet. */
function backupBucket(env: Env, account: string): { name: string } | { skip: string } {
  const endpoint = env[BACKUP.endpoint]?.trim();
  if (endpoint && endpoint !== r2Endpoint(account)) return { skip: `The backups go to ${endpoint}, not to R2 of this account: create that key yourself.` };
  const name = env[BACKUP.bucket]?.trim() || DEFAULT_BUCKET;
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) throw new SpecError(`'${name}' is not a valid R2 bucket name: 3 to 63 lowercase letters, digits and hyphens.`);
  return { name };
}

/** What the spec needs from Cloudflare and is not set: pure, so tests need no network. */
export function wanted(spec: Spec, env: Env, account: string): Omit<SetupPlan, "bucket"> & { bucketName?: string } {
  const list = requirements(spec);
  const tokens: PlannedToken[] = [];
  const sets: string[] = [];
  const notes: string[] = [];
  let bucketName: string | undefined;
  const cf = list.find((r) => r.name === CLOUDFLARE.tokenEnv);
  if (cf && !set(env, CLOUDFLARE.tokenEnv)) {
    tokens.push({ name: `stardust-${spec.name}`, permissions: cf.permissions });
    sets.push(CLOUDFLARE.tokenEnv);
  } else if (cf) notes.push(`${CLOUDFLARE.tokenEnv} is already set: kept.`);
  if (cf && !set(env, CLOUDFLARE.accountEnv)) sets.push(CLOUDFLARE.accountEnv);
  const backups = list.some((r) => r.name === BACKUP.access);
  if (backups && set(env, BACKUP.access)) notes.push(`${BACKUP.access} is already set: the backups keep their key.`);
  else if (backups) {
    const b = backupBucket(env, account);
    if ("skip" in b) notes.push(b.skip);
    else {
      bucketName = b.name;
      tokens.push({ name: `stardust-${spec.name}-backups`, permissions: [`Object Read & Write on bucket ${b.name} only`], bucket: b.name });
      sets.push(BACKUP.endpoint, BACKUP.bucket, BACKUP.access, BACKUP.secret);
    }
  }
  const password = backups && !set(env, BACKUP.password);
  if (password) sets.push(BACKUP.password);
  return { account, tokens, password, sets, notes, ...(bucketName ? { bucketName } : {}) };
}

/** The account the setup token works on: the one given, or its only one. */
async function accountOf(call: Call, env: Env): Promise<string> {
  const given = env[CLOUDFLARE.accountEnv]?.trim();
  if (given) return given;
  const accounts = await call<{ id: string; name: string }[]>("GET", "/accounts?per_page=50");
  if (accounts.length === 1) return accounts[0]!.id;
  throw new SpecError(accounts.length
    ? `The setup token reaches ${accounts.length} accounts (${accounts.map((a) => a.name).join(", ")}): set ${CLOUDFLARE.accountEnv} to the id of the one to use.`
    : `The setup token reaches no account. It must be an account token with ${SETUP_PERMISSIONS.join(" and ")}.`);
}

function setupCall(env: Env, request: Request): Call {
  const token = env[SETUP_TOKEN_ENV]?.trim();
  if (!token) throw new SpecError(`Creating the Cloudflare credentials needs ${SETUP_TOKEN_ENV}: an account token with only ${SETUP_PERMISSIONS.join(" and ")}. Enter it with credentials.`);
  return cloudflare(token, request);
}

async function bucketExists(call: Call, account: string, name: string): Promise<boolean> {
  try {
    await call("GET", `/accounts/${account}/r2/buckets/${name}`);
    return true;
  } catch (err) {
    if (/HTTP 404/.test((err as Error).message)) return false;
    throw err;
  }
}

/** Says what setup would create, reading only. */
export async function planSetup(spec: Spec, env: Env = process.env, request: Request = fetch): Promise<SetupPlan> {
  const call = setupCall(env, request);
  const account = await accountOf(call, env);
  const { bucketName, ...w } = wanted(spec, env, account);
  const plan: SetupPlan = { ...w, ...(bucketName ? { bucket: { name: bucketName, exists: await bucketExists(call, account, bucketName) } } : {}) };
  if (plan.tokens.length) {
    const existing = await call<{ name: string }[]>("GET", `/accounts/${account}/tokens?per_page=50`);
    for (const t of plan.tokens.filter((t) => existing.some((e) => e.name === t.name))) {
      plan.notes.push(`A token named ${t.name} already exists: it is left as it is, and a new one is created. If nothing uses the old one, delete it in Cloudflare (Manage Account > Account API Tokens).`);
    }
  }
  return plan;
}

export function describeSetup(spec: Spec, plan: SetupPlan): string[] {
  const lines = [`Cloudflare credentials of '${spec.name}', in account ${plan.account}:`];
  if (plan.bucket) lines.push(plan.bucket.exists ? `- R2 bucket ${plan.bucket.name}: exists, used as it is.` : `- Creates the R2 bucket ${plan.bucket.name} (R2 charges for what is stored: 0.015 USD per GB a month, the first 10 GB free).`);
  for (const t of plan.tokens) lines.push(`- Creates the token ${t.name}: ${t.permissions.join("; ")}.`);
  if (plan.password) lines.push(`- Generates ${BACKUP.password}, which encrypts the backups. If other clusters restore these backups, set theirs instead; keep a copy outside the cluster either way.`);
  if (!plan.sets.length) lines.push("- Nothing: every Cloudflare credential this spec uses is set.");
  else lines.push(`Sets ${plan.sets.join(", ")}.`);
  return [...lines, ...plan.notes];
}

interface PermissionGroup { id: string; name: string; scopes: string[] }

/** "Account: Workers Scripts: Edit" is the group "Workers Scripts Write"; "Zone: Zone: Read", "Zone Read". */
export function groupName(permission: string): { name: string; zone: boolean } {
  const m = /^(Account|Zone): (.+): (Edit|Read)$/.exec(permission);
  if (!m) throw new SpecError(`Unknown Cloudflare permission '${permission}'.`);
  return { name: `${m[2]} ${m[3] === "Edit" ? "Write" : "Read"}`, zone: m[1] === "Zone" };
}

function policiesFor(t: PlannedToken, account: string, groups: PermissionGroup[]): unknown[] {
  const find = (name: string) => {
    const g = groups.find((x) => x.name === name);
    if (!g) throw new SpecError(`Cloudflare has no permission group '${name}' for account tokens.`);
    return { id: g.id };
  };
  if (t.bucket) return [{ effect: "allow", resources: { [`com.cloudflare.edge.r2.bucket.${account}_default_${t.bucket}`]: "*" }, permission_groups: [find(R2_OBJECTS)] }];
  const parsed = t.permissions.map(groupName);
  const accountGroups = parsed.filter((p) => !p.zone).map((p) => find(p.name));
  const zoneGroups = parsed.filter((p) => p.zone).map((p) => find(p.name));
  return [
    ...(accountGroups.length ? [{ effect: "allow", resources: { [`com.cloudflare.api.account.${account}`]: "*" }, permission_groups: accountGroups }] : []),
    ...(zoneGroups.length ? [{ effect: "allow", resources: { [`com.cloudflare.api.account.${account}`]: { "com.cloudflare.api.account.zone.*": "*" } }, permission_groups: zoneGroups }] : []),
  ];
}

/** An R2 key is a token seen through S3: its id, and the SHA-256 of its value. */
export const r2Key = (token: { id: string; value: string }) => ({ access: token.id, secret: createHash("sha256").update(token.value).digest("hex") });

/** A new token takes a few seconds to work everywhere: the key is tried until it reads the bucket. */
async function waitForKey(config: { endpoint: string; bucket: string; accessKey: string; secretKey: string }, request: Request, sleep: (ms: number) => Promise<void>): Promise<void> {
  let last: unknown;
  for (let i = 0; i < 12; i++) {
    try {
      await listFolders(config, "", request);
      return;
    } catch (err) {
      last = err;
      await sleep(5_000);
    }
  }
  throw new SpecError(`The new key of bucket ${config.bucket} does not work after a minute: ${(last as Error).message}`);
}

/** Creates what planSetup said and returns the values to keep. The caller saves them; they are never printed. */
export async function runSetup(spec: Spec, env: Env = process.env, request: Request = fetch, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<{ values: Record<string, string>; lines: string[] }> {
  const call = setupCall(env, request);
  const plan = await planSetup(spec, env, request);
  const values: Record<string, string> = {};
  const lines: string[] = [];
  if (plan.bucket && !plan.bucket.exists) {
    await call("POST", `/accounts/${plan.account}/r2/buckets`, { name: plan.bucket.name });
    lines.push(`Created the R2 bucket ${plan.bucket.name}.`);
  }
  const groups = plan.tokens.length ? await call<PermissionGroup[]>("GET", `/accounts/${plan.account}/tokens/permission_groups`) : [];
  for (const t of plan.tokens) {
    const created = await call<{ id: string; value: string }>("POST", `/accounts/${plan.account}/tokens`, { name: t.name, policies: policiesFor(t, plan.account, groups) });
    lines.push(`Created the token ${t.name} (id ${created.id}).`);
    if (!t.bucket) {
      values[CLOUDFLARE.tokenEnv] = created.value;
      continue;
    }
    const key = r2Key(created);
    Object.assign(values, { [BACKUP.endpoint]: r2Endpoint(plan.account), [BACKUP.bucket]: t.bucket, [BACKUP.access]: key.access, [BACKUP.secret]: key.secret });
    await waitForKey({ endpoint: r2Endpoint(plan.account), bucket: t.bucket, accessKey: key.access, secretKey: key.secret }, request, sleep);
    lines.push(`Its key reads bucket ${t.bucket}.`);
  }
  if (plan.sets.includes(CLOUDFLARE.accountEnv)) values[CLOUDFLARE.accountEnv] = plan.account;
  if (plan.password) values[BACKUP.password] = randomBytes(24).toString("base64url");
  return { values, lines };
}

/**
 * Where the new credentials are kept: the Infisical project the folder of the spec is linked
 * to, or the encrypted file of the cluster. Known before anything is created, so a token is
 * never created without a place to keep it.
 */
export function destination(spec: Spec, specDir: string, env: Env = process.env): { where: string; save: (values: Record<string, string>) => Promise<string> } {
  const folder = linkedFolder(specDir);
  const keepInEnv = (values: Record<string, string>) => Object.assign(env, values);
  if (folder) {
    return { where: `the Infisical project linked in ${folder}`, save: async (values) => {
      const where = await saveToInfisical(values, folder, env, undefined, spec.credentials?.infisical);
      keepInEnv(values);
      return `Saved ${Object.keys(values).join(", ")} in ${where}.`;
    } };
  }
  if ((env[PASSWORD_ENV] ?? "").length < 16) throw new SpecError(`To keep the new credentials encrypted, ${PASSWORD_ENV} must be set (at least 16 characters): enter it with credentials, or link the folder to Infisical.`);
  return { where: credentialsFile(spec.name, env), save: async (values) => {
    const said = await changeCredentials(spec, { set: values }, env);
    keepInEnv(values);
    return said;
  } };
}
