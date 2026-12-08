/**
 * Undoes spaces_setup once a cluster is gone: deletes the Spaces bucket of its backups (with every backup in it)
 * and its key, and forgets them. Two steps like destroy: backups_remove_plan says what is in the bucket and saves
 * an id; backups_remove deletes with that id. Spaces is billed while any bucket of the account exists.
 */
import { access, rm } from "node:fs/promises";
import path from "node:path";
import { BACKUP_VARS as BACKUP } from "./backup.js";
import { changeCredentials } from "./credentials.js";
import { SPACES_SETUP } from "./requirements.js";
import { saveReview, takeReview } from "./reviewed.js";
import { listKeys, signedHeaders, waitForKey, type BucketConfig } from "./s3.js";
import { SpecError, type Spec } from "./spec.js";

type Env = Record<string, string | undefined>;
type Request = typeof fetch;

const SPACES = /^[a-z0-9]+\.digitaloceanspaces\.com$/;
const API = "https://api.digitalocean.com/v2";
const BUCKET_FILE = "spaces-bucket";

export interface RemoveDeps { env?: Env; request?: Request; sleep?: (ms: number) => Promise<void> }

/** The bucket and key the credentials of this cluster hold, if they are Spaces'. */
function savedBucket(env: Env): BucketConfig {
  const endpoint = env[BACKUP.endpoint]?.trim();
  const bucket = env[BACKUP.bucket]?.trim();
  if (!endpoint || !bucket || !env[BACKUP.accessKey] || !env[BACKUP.secretKey]) throw new SpecError("This cluster has no backup bucket saved in its credentials: nothing to remove.");
  if (!SPACES.test(endpoint)) throw new SpecError(`The backups go to ${endpoint}, not to DigitalOcean Spaces: remove that bucket in its provider (an R2 bucket from the Cloudflare dashboard, R2 > the bucket > Settings > Delete).`);
  return { endpoint, bucket, accessKey: env[BACKUP.accessKey]!, secretKey: env[BACKUP.secretKey]! };
}

async function deployed(dir: string): Promise<boolean> {
  return access(path.join(dir, "applied.yaml")).then(() => true, () => false);
}

/** What removing the bucket would delete, and an id; refuses while the cluster still runs. */
export async function previewBackupsRemove(spec: Spec, dir: string, deps: RemoveDeps = {}): Promise<string> {
  const env = deps.env ?? process.env;
  if (await deployed(dir)) throw new SpecError(`'${spec.name}' is still deployed from this folder, and its databases write their backups to that bucket. Destroy the cluster first (destroy_plan), then remove its backups.`);
  const config = savedBucket(env);
  const files = await listKeys(config, "", deps.request ?? fetch);
  const id = await saveReview(dir, "backups_remove", [config.bucket, files.length]);
  return [
    `Removing the backups of '${spec.name}' deletes, in DigitalOcean Spaces:`,
    `- The bucket ${config.bucket} (${config.endpoint}) and the ${files.length} file(s) in it: ${files.length ? "every backup of the databases of this cluster. They cannot be recovered afterwards." : "it is empty."}`,
    `- The key stardust-${spec.name}-backups, and the backup credentials saved for '${spec.name}' (${BACKUP.endpoint}, ${BACKUP.bucket}, ${BACKUP.accessKey}, ${BACKUP.secretKey}, ${BACKUP.password}).`,
    "If another cluster restores from these backups (a standby, a copy of production), it loses them too. Spaces stops billing its 5 USD a month only when the account has no bucket left.",
    `Removal id: ${id}`,
  ].join("\n");
}

function doApi(env: Env, request: Request) {
  const token = env[SPACES_SETUP.env]?.trim();
  if (!token) throw new SpecError(`Removing the bucket needs ${SPACES_SETUP.env}, the token spaces_setup used. Enter it with credentials.`);
  return async <T>(method: string, route: string, body?: { name: string; grants: { bucket: string; permission: string }[] }): Promise<T> => {
    const res = await request(`${API}${route}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    if (!res.ok) throw new SpecError(`DigitalOcean answered HTTP ${res.status} to ${method} ${route}: ${text.slice(0, 200)}`);
    // SAFETY: the documented body of that route of DigitalOcean's API; empty for a DELETE.
    return (text ? JSON.parse(text) : null) as T;
  };
}

async function s3Delete(config: BucketConfig, objectPath: string, request: Request): Promise<void> {
  const res = await request(`https://${config.endpoint}${objectPath}`, { method: "DELETE", headers: signedHeaders(config, objectPath, "", new Date(), "DELETE") });
  if (!res.ok && res.status !== 404) throw new SpecError(`Spaces did not delete ${objectPath}: HTTP ${res.status} ${/<Code>([^<]*)/.exec(await res.text())?.[1] ?? ""}`);
}

/** Every file, then the bucket, with a temporary key of full access that is always deleted. */
async function emptyAndDelete(saved: BucketConfig, call: ReturnType<typeof doApi>, request: Request, sleep: (ms: number) => Promise<void>): Promise<number> {
  const { key } = await call<{ key: { access_key: string; secret_key: string } }>("POST", "/spaces/keys", { name: `stardust-${saved.bucket}-remove-temporary`, grants: [{ bucket: "", permission: "fullaccess" }] });
  try {
    const config = { ...saved, accessKey: key.access_key, secretKey: key.secret_key };
    await waitForKey(config, request, sleep);
    const files = await listKeys(config, "", request);
    for (const f of files) await s3Delete(config, `/${config.bucket}/${f.split("/").map(encodeURIComponent).join("/")}`, request);
    await s3Delete(config, `/${config.bucket}`, request);
    return files.length;
  } finally {
    await call("DELETE", `/spaces/keys/${key.access_key}`);
  }
}

/** Deletes what backups_remove_plan said, with its id. */
export async function removeBackups(spec: Spec, dir: string, id: string, deps: RemoveDeps = {}): Promise<string> {
  const env = deps.env ?? process.env;
  const request = deps.request ?? fetch;
  if (await deployed(dir)) throw new SpecError(`'${spec.name}' is deployed again: its backups stay.`);
  const saved = savedBucket(env);
  await takeReview(dir, "backups_remove", id, [saved.bucket, (await listKeys(saved, "", request)).length]);
  const call = doApi(env, request);
  const deleted = await emptyAndDelete(saved, call, request, deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
  const { keys } = await call<{ keys: { name: string; access_key: string }[] }>("GET", "/spaces/keys?per_page=200");
  const mine = keys.filter((k) => k.access_key === saved.accessKey || k.name === `stardust-${spec.name}-backups`);
  for (const k of mine) await call("DELETE", `/spaces/keys/${k.access_key}`);
  await changeCredentials(spec, { unset: [BACKUP.endpoint, BACKUP.bucket, BACKUP.accessKey, BACKUP.secretKey, BACKUP.password] }, env);
  await rm(path.join(dir, BUCKET_FILE), { force: true });
  return `Deleted the Spaces bucket ${saved.bucket} with its ${deleted} file(s), and the key${mine.length === 1 ? "" : "s"} ${mine.map((k) => k.name).join(", ") || "(none found)"}; forgot the backup credentials of '${spec.name}'. If ${SPACES_SETUP.env} is no longer needed, delete that token in DigitalOcean (API > Tokens).`;
}
