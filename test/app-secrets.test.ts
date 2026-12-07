import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { test } from "node:test";
import { appSecretsStatus, formatAppSecrets, startAppSecretsPage } from "../src/app-secrets.js";
import { decryptSecrets, updateSecretsFile } from "../src/secrets.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

const PW = "a long secrets password";
const spec = parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
apps:
  - { name: web, image: ghcr.io/acme/web, port: 80, secrets: secrets/web.env, env: { APP_ENV: production } }
  - { name: worker, image: ghcr.io/acme/worker }`);

function post(url: string, body: string): Promise<{ status: number; body: string }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { host: u.host, "content-type": "application/x-www-form-urlencoded" } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const read = async (dir: string) => decryptSecrets(await readFile(path.join(dir, "secrets/web.env"), "utf8"), PW);

test("app_secrets gives the names each app holds, what an example asks for, and the apps without a file", async () => {
  const dir = tempDir("stardust-appsec-");
  await writeFile(path.join(dir, ".env.example"), "APP_KEY=\nDB_PASSWORD=change-me\nAPP_ENV=local\n");
  let s = await appSecretsStatus(spec, dir);
  assert.deepEqual(s.apps[0], { app: "web", file: "secrets/web.env", exists: false, names: [], missing: ["APP_KEY", "DB_PASSWORD"] }, "APP_ENV is in the plain env of the app");
  assert.deepEqual(s.without, ["worker"]);
  await updateSecretsFile(path.join(dir, "secrets/web.env"), PW, { set: { APP_KEY: "base64:secret-value" } });
  s = await appSecretsStatus(spec, dir);
  const out = formatAppSecrets(s);
  assert.match(out, /web: secrets\/web\.env holds APP_KEY\. Missing from \.env\.example: DB_PASSWORD\./);
  assert.match(out, /Without secret variables: worker/);
  assert.ok(!out.includes("secret-value"), "never a value");
});

test("the page saves added lines, an imported .env, changes and deletions, encrypted in the repository", async () => {
  const dir = tempDir("stardust-appsec-");
  await updateSecretsFile(path.join(dir, "secrets/web.env"), PW, { set: { OLD: "1", KEEP: "same" } });
  const outside = path.join(tempDir("stardust-dotenv-"), ".env");
  await writeFile(outside, "DB_PASSWORD=from-sevalla\nMAIL_HOST=smtp.example.com\n");
  const env: Record<string, string | undefined> = {};
  const page = await startAppSecretsPage(spec, dir, { env });
  const fields = new URLSearchParams({ "add:web": "STRIPE_KEY=sk_live_x\nMAIL_HOST=wins-over-import", "import:web": outside, "set:web:KEEP": "", STARDUST_SECRETS_PASSWORD: PW });
  fields.append("unset:web", "OLD");
  const res = await post(page.url, fields.toString());
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(await read(dir), { KEEP: "same", DB_PASSWORD: "from-sevalla", MAIL_HOST: "wins-over-import", STRIPE_KEY: "sk_live_x" });
  assert.equal(env.STARDUST_SECRETS_PASSWORD, PW, "kept in memory for apply");
  const names = await page.done;
  assert.ok(names.includes("OLD") && names.includes("STRIPE_KEY"));
  assert.ok(!res.body.includes("sk_live_x") && !res.body.includes("from-sevalla"), "the answer never shows a value");
});

test("the page refuses a wrong password, a missing file to import and an empty form, and keeps the file as it was", async () => {
  const dir = tempDir("stardust-appsec-");
  await updateSecretsFile(path.join(dir, "secrets/web.env"), PW, { set: { A: "1" } });
  const page = await startAppSecretsPage(spec, dir, { env: {} });
  const wrong = await post(page.url, new URLSearchParams({ "add:web": "B=2", STARDUST_SECRETS_PASSWORD: "another long password!!" }).toString());
  assert.equal(wrong.status, 400);
  const missing = await post(page.url, new URLSearchParams({ "import:web": path.join(dir, "nope.env"), STARDUST_SECRETS_PASSWORD: PW }).toString());
  assert.match(missing.body, /is not a file/);
  const empty = await post(page.url, new URLSearchParams({ STARDUST_SECRETS_PASSWORD: PW }).toString());
  assert.match(empty.body, /Nothing to save/);
  assert.deepEqual(await read(dir), { A: "1" });
  page.close();
});
