import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { requirements, SPACES_SETUP } from "./requirements.js";
import { signedHeaders, waitForKey, type BucketConfig } from "./s3.js";
import { BACKUP_VARS as BACKUP } from "./backup.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * Creates the Spaces bucket of the backups and a key limited to it, from one
 * DigitalOcean token with the Spaces scopes (docs/tokens.md, "Que stardust cree
 * la llave de Spaces"). The API cannot create a bucket, and a key limited to a
 * bucket cannot be made before the bucket exists ("invalid grant"), so a
 * temporary key with full access creates it through S3 and is always deleted.
 */

type Env = Record<string, string | undefined>;
type Request = typeof fetch;

const API = "https://api.digitalocean.com/v2";
/** Regions with Spaces (2026-12-07). */
const SPACES_REGIONS = ["nyc3", "sfo2", "sfo3", "ams3", "sgp1", "fra1", "syd1", "blr1", "lon1", "tor1", "atl1"];
const DEFAULT_REGION = "nyc3";
const ENDPOINT = /^([a-z0-9]+)\.digitaloceanspaces\.com$/;
const BUCKET_FILE = "spaces-bucket";

export interface SpacesPlan {
  /** Unset when there is nothing to create. */
  bucket?: { name: string; region: string; endpoint: string };
  keyName?: string;
  password: boolean;
  sets: string[];
  notes: string[];
}

const set = (env: Env, name: string) => !!env[name]?.trim();

/** Where the bucket goes: the region of the endpoint given, else the cluster's if Spaces has it, else nyc3. */
export function spacesRegion(spec: Spec, env: Env): string | { skip: string } {
  const endpoint = env[BACKUP.endpoint]?.trim();
  if (endpoint) {
    const m = ENDPOINT.exec(endpoint);
    return m ? m[1]! : { skip: `The backups go to ${endpoint}, not to Spaces: create that key yourself (or use cloudflare_setup for R2).` };
  }
  return spec.provider === "digitalocean" && SPACES_REGIONS.includes(spec.region) ? spec.region : DEFAULT_REGION;
}

/** Bucket names are global to Spaces, so a new one gets a random ending, kept so a second run reuses it. */
async function bucketName(spec: Spec, env: Env, dir: string): Promise<string> {
  const given = env[BACKUP.bucket]?.trim();
  const name = given || (await readFile(path.join(dir, BUCKET_FILE), "utf8").catch(() => "")).trim() || `${spec.name}-backups-${randomBytes(3).toString("hex")}`;
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) throw new SpecError(`'${name}' is not a valid Spaces bucket name: 3 to 63 lowercase letters, digits and hyphens.`);
  if (!given) {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, BUCKET_FILE), name);
  }
  return name;
}

interface SpacesKey { name: string; access_key: string; secret_key?: string }

function api(env: Env, request: Request) {
  const token = env[SPACES_SETUP.env]?.trim();
  if (!token) throw new SpecError(`Creating the Spaces key needs ${SPACES_SETUP.env}: a DigitalOcean token with only ${SPACES_SETUP.permissions.join(" and ")}. Enter it with credentials.`);
  return async <T>(method: string, route: string, body?: unknown): Promise<T> => {
    const res = await request(`${API}${route}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    if (!res.ok) throw new SpecError(`DigitalOcean answered HTTP ${res.status} to ${method} ${route}: ${text.slice(0, 200)}${res.status === 403 ? `. The token needs ${SPACES_SETUP.permissions.join(" and ")}.` : ""}`);
    return (text ? JSON.parse(text) : null) as T;
  };
}

/** Says what spaces_setup would create. Reads only, except the local file with the chosen bucket name. */
export async function planSpacesSetup(spec: Spec, dir: string, env: Env = process.env, request: Request = fetch): Promise<SpacesPlan> {
  const notes: string[] = [];
  const empty = (note: string): SpacesPlan => ({ password: false, sets: [], notes: [note] });
  if (!requirements(spec).some((r) => r.name === BACKUP.accessKey)) return empty("This spec has no databases: no backups to keep.");
  if (set(env, BACKUP.accessKey)) return empty(`${BACKUP.accessKey} is already set: the backups keep their key.`);
  const region = spacesRegion(spec, env);
  if (typeof region !== "string") return empty(region.skip);
  const call = api(env, request);
  const name = await bucketName(spec, env, dir);
  const keyName = `stardust-${spec.name}-backups`;
  const { keys } = await call<{ keys: SpacesKey[] }>("GET", "/spaces/keys?per_page=200");
  if (keys.some((k) => k.name === keyName)) notes.push(`A Spaces key named ${keyName} already exists: it is left as it is, and a new one is created. If nothing uses the old one, delete it (Spaces Object Storage > Access Keys).`);
  const password = !set(env, BACKUP.password);
  const sets = [BACKUP.endpoint, BACKUP.bucket, BACKUP.accessKey, BACKUP.secretKey, ...(password ? [BACKUP.password] : [])];
  return { bucket: { name, region, endpoint: `${region}.digitaloceanspaces.com` }, keyName, password, sets, notes };
}

export function describeSpacesSetup(spec: Spec, plan: SpacesPlan): string[] {
  const lines = [`Spaces key of the backups of '${spec.name}':`];
  if (plan.bucket) {
    lines.push(`- Creates the Spaces bucket ${plan.bucket.name} in ${plan.bucket.region}, unless this account has it already. Spaces costs 5 USD a month per account, 250 GiB and 1 TiB of transfer included, then 0.02 USD per GiB.`);
    lines.push(`- Creates the key ${plan.keyName}, which only reads and writes that bucket. To create the bucket it makes a temporary key with full access, deleted at the end.`);
  }
  if (plan.password) lines.push(`- Generates ${BACKUP.password}, which encrypts the backups. If other clusters restore these backups, set theirs instead; keep a copy outside the cluster either way.`);
  lines.push(plan.sets.length ? `Sets ${plan.sets.join(", ")}.` : "- Nothing.");
  return [...lines, ...plan.notes];
}

/** Creates the bucket with a key that may; the bucket of this account already being there is fine. */
async function createBucket(config: BucketConfig, request: Request, sleep: (ms: number) => Promise<void>): Promise<boolean> {
  let last = "";
  // A new key takes a few seconds to work.
  for (let i = 0; i < 12; i++) {
    const p = `/${config.bucket}`;
    const res = await request(`https://${config.endpoint}${p}`, { method: "PUT", headers: signedHeaders(config, p, "", new Date(), "PUT"), signal: AbortSignal.timeout(30_000) });
    const code = /<Code>([^<]*)/.exec(await res.text())?.[1] ?? "";
    if (res.ok) return true;
    if (code === "BucketAlreadyOwnedByYou") return false;
    if (code === "BucketAlreadyExists") throw new SpecError(`The Spaces bucket ${config.bucket} belongs to another account: bucket names are global. Set ${BACKUP.bucket} to another name, or unset it for a random one.`);
    last = `HTTP ${res.status} ${code}`.trim();
    await sleep(5_000);
  }
  throw new SpecError(`Spaces did not create the bucket ${config.bucket}: ${last}.`);
}

/** Creates what planSpacesSetup said and returns the values to keep. The caller saves them; they are never printed. */
export async function runSpacesSetup(spec: Spec, dir: string, env: Env = process.env, request: Request = fetch, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<{ values: Record<string, string>; lines: string[] }> {
  const plan = await planSpacesSetup(spec, dir, env, request);
  if (!plan.bucket) return { values: {}, lines: plan.notes };
  const call = api(env, request);
  const { name, endpoint } = plan.bucket;
  const lines: string[] = [];
  const { key: temp } = await call<{ key: SpacesKey }>("POST", "/spaces/keys", { name: `stardust-${spec.name}-setup-temporary`, grants: [{ bucket: "", permission: "fullaccess" }] });
  try {
    const created = await createBucket({ endpoint, bucket: name, accessKey: temp.access_key, secretKey: temp.secret_key! }, request, sleep);
    lines.push(created ? `Created the Spaces bucket ${name} in ${plan.bucket.region}.` : `The Spaces bucket ${name} was already there: used as it is.`);
  } finally {
    await call("DELETE", `/spaces/keys/${temp.access_key}`);
  }
  const { key } = await call<{ key: SpacesKey }>("POST", "/spaces/keys", { name: plan.keyName, grants: [{ bucket: name, permission: "readwrite" }] });
  lines.push(`Created the key ${plan.keyName}, limited to ${name}; deleted the temporary one.`);
  const values: Record<string, string> = { [BACKUP.endpoint]: endpoint, [BACKUP.bucket]: name, [BACKUP.accessKey]: key.access_key, [BACKUP.secretKey]: key.secret_key! };
  await waitForKey({ endpoint, bucket: name, accessKey: key.access_key, secretKey: key.secret_key! }, request, sleep);
  lines.push(`Its key reads bucket ${name}.`);
  if (plan.password) values[BACKUP.password] = randomBytes(24).toString("base64url");
  return { values, lines };
}
