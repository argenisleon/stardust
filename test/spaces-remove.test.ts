import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { changeCredentials, savedNames } from "../src/credentials.js";
import { parseSpec } from "../src/spec.js";
import { previewBackupsRemove, removeBackups } from "../src/spaces-remove.js";
import { tempDir } from "./tmp.js";

const spec = parseSpec(`name: shop\nprovider: digitalocean\nregion: nyc3\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 2 }]\nplatform: { storage: true, postgres: [{ name: blog, size: 1 }] }`);

const backups = (env: Record<string, string>) => ({
  ...env,
  STARDUST_BACKUP_ENDPOINT: "nyc3.digitaloceanspaces.com", STARDUST_BACKUP_BUCKET: "shop-backups-abc123",
  STARDUST_BACKUP_ACCESS_KEY: "RWKEY", STARDUST_BACKUP_SECRET_KEY: "rwsecret", STARDUST_BACKUP_PASSWORD: "pw",
});

/** Spaces with two backups, and DigitalOcean's API for its keys; records every call. */
function fakeSpaces() {
  const asked: string[] = [];
  let files = ["blog/base/1.tar", "blog/wals/2"];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    asked.push(`${method} ${u}`);
    if (u.includes("api.digitalocean.com")) {
      if (method === "POST") return new Response(JSON.stringify({ key: { access_key: "TEMP", secret_key: "t" } }), { status: 201 });
      if (method === "GET") return new Response(JSON.stringify({ keys: [{ name: "stardust-shop-backups", access_key: "RWKEY" }, { name: "other", access_key: "OTHER" }] }));
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      files = files.filter((f) => !u.endsWith(`/${f}`));
      return new Response(null, { status: 204 });
    }
    return new Response(`<ListBucketResult>${files.map((f) => `<Contents><Key>${f}</Key></Contents>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`);
  }) as typeof fetch;
  return { asked, request, left: () => files };
}

test("the plan says how many backups go, and the removal deletes them, the bucket and its key, and forgets them", async () => {
  const home = tempDir();
  const env = backups({ STARDUST_HOME: home, STARDUST_SECRETS_PASSWORD: "a-password-of-16+", STARDUST_DO_SPACES_SETUP_TOKEN: "setup" });
  await changeCredentials(spec, { set: { STARDUST_BACKUP_BUCKET: "shop-backups-abc123", STARDUST_BACKUP_PASSWORD: "pw" } }, env);
  const s3 = fakeSpaces();
  const dir = tempDir();
  const preview = await previewBackupsRemove(spec, dir, { env, request: s3.request });
  assert.match(preview, /The bucket shop-backups-abc123 \(nyc3\.digitaloceanspaces\.com\) and the 2 file\(s\) in it: every backup/);
  const id = /Removal id: (\w+)/.exec(preview)![1]!;
  const out = await removeBackups(spec, dir, id, { env, request: s3.request, sleep: async () => {} });
  assert.match(out, /Deleted the Spaces bucket shop-backups-abc123 with its 2 file\(s\), and the key stardust-shop-backups/);
  assert.deepEqual(s3.left(), []);
  assert.ok(s3.asked.includes("DELETE https://nyc3.digitaloceanspaces.com/shop-backups-abc123"), "the bucket itself");
  assert.ok(s3.asked.includes("DELETE https://api.digitalocean.com/v2/spaces/keys/TEMP"), "the temporary key is always deleted");
  assert.ok(s3.asked.includes("DELETE https://api.digitalocean.com/v2/spaces/keys/RWKEY"));
  assert.ok(!s3.asked.includes("DELETE https://api.digitalocean.com/v2/spaces/keys/OTHER"), "another key is left alone");
  assert.ok(!(await savedNames(spec, env)).some((n) => n.startsWith("STARDUST_BACKUP_")), "the backup credentials are forgotten");
});

test("it refuses while the cluster is deployed, and points R2 to its dashboard", async () => {
  const dir = tempDir();
  await writeFile(path.join(dir, "applied.yaml"), "name: shop");
  await assert.rejects(previewBackupsRemove(spec, dir, { env: backups({}) }), /still deployed from this folder.*Destroy the cluster first/);
  const r2 = { ...backups({}), STARDUST_BACKUP_ENDPOINT: "abc.r2.cloudflarestorage.com" };
  await assert.rejects(previewBackupsRemove(spec, tempDir(), { env: r2 }), /not to DigitalOcean Spaces.*Cloudflare dashboard/);
  await assert.rejects(previewBackupsRemove(spec, tempDir(), { env: {} }), /no backup bucket saved/);
});
