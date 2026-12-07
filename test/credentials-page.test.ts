import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { test } from "node:test";
import { startCredentialsPage } from "../src/credentials-page.js";
import { changeCredentials, credentialsFile, loadCredentials } from "../src/credentials.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

const PW = "a long credentials password";
const spec = parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
platform: { storage: true }`);

/** A raw request, so the test can send the Host and Origin a browser or an attacker would. */
function send(url: string, opts: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: string }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: opts.method ?? "GET", headers: { host: u.host, ...(opts.body ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...opts.headers } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

test("the page lists what the spec needs and saves what is pasted, encrypted", async () => {
  const env: Record<string, string | undefined> = { STARDUST_HOME: tempDir("stardust-page-") };
  const page = await startCredentialsPage(spec, { env });
  assert.match(page.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
  const get = await send(page.url);
  assert.equal(get.status, 200);
  assert.match(get.body, /name="DIGITALOCEAN_TOKEN" type="password"/);
  assert.match(get.body, /name="STARDUST_CSI_TOKEN"/);
  assert.match(get.body, /name="STARDUST_SECRETS_PASSWORD"/, "asks for the password when the environment lacks it");
  assert.match(get.body, /block_storage: create, read, delete/, "shows the permissions to give");
  // With "no-referrer" Chromium sends "Origin: null" with the form, which the page refuses: nothing could be saved.
  assert.match(get.body, /<meta name="referrer" content="same-origin">/, "the form must send its own origin");

  const post = await send(page.url, { method: "POST", body: form({ DIGITALOCEAN_TOKEN: "dop_v1_deploy", STARDUST_CSI_TOKEN: "", STARDUST_SECRETS_PASSWORD: PW }), headers: { origin: new URL(page.url).origin } });
  assert.equal(post.status, 200);
  assert.ok(!post.body.includes("dop_v1"), "the answer does not repeat the value");
  assert.deepEqual(await page.done, ["DIGITALOCEAN_TOKEN"], "empty fields are left alone");
  assert.ok(!(await readFile(credentialsFile("shop", env), "utf8")).includes("dop_v1"));
  assert.equal(env.STARDUST_SECRETS_PASSWORD, PW, "kept in memory, so plan and apply can open the file");
  const later: Record<string, string | undefined> = { STARDUST_HOME: env.STARDUST_HOME, STARDUST_SECRETS_PASSWORD: PW };
  assert.deepEqual(await loadCredentials(spec, later), ["DIGITALOCEAN_TOKEN"]);
  await assert.rejects(send(page.url), "closed once saved");
});

test("only requests for its own address and path reach it", async () => {
  const page = await startCredentialsPage(spec, { env: { STARDUST_HOME: tempDir("stardust-page-"), STARDUST_SECRETS_PASSWORD: PW } });
  const { origin, host } = new URL(page.url);
  assert.equal((await send(`${origin}/`)).status, 404, "another path");
  assert.equal((await send(page.url, { headers: { host: `evil.example:${new URL(page.url).port}` } })).status, 404, "another host name pointing here (DNS rebinding)");
  const fromElsewhere = await send(page.url, { method: "POST", body: form({ DIGITALOCEAN_TOKEN: "x" }), headers: { origin: "https://evil.example" } });
  assert.equal(fromElsewhere.status, 404, "a form posted from another site");
  assert.equal((await send(page.url, { headers: { host } })).status, 200, "still open for the real one");
  page.close();
  assert.deepEqual(await page.done, []);
});

test("mistakes are shown on the page, which stays open", async () => {
  const env: Record<string, string | undefined> = { STARDUST_HOME: tempDir("stardust-page-"), STARDUST_SECRETS_PASSWORD: PW };
  await changeCredentials(spec, { set: { STARDUST_CSI_TOKEN: "old" } }, env);
  const page = await startCredentialsPage(spec, { env: { STARDUST_HOME: env.STARDUST_HOME } });
  const empty = await send(page.url, { method: "POST", body: form({ DIGITALOCEAN_TOKEN: "", STARDUST_SECRETS_PASSWORD: PW }) });
  assert.equal(empty.status, 400);
  assert.match(empty.body, /Nothing to save/);
  const wrong = await send(page.url, { method: "POST", body: form({ DIGITALOCEAN_TOKEN: "new", STARDUST_SECRETS_PASSWORD: "another long password!" }) });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body, /class="err"/);
  assert.match((await send(page.url)).body, /STARDUST_CSI_TOKEN <span class="state">saved/, "still open, and tells what is already saved");
  page.close();
});

test("the page expires on its own", async () => {
  const page = await startCredentialsPage(spec, { env: { STARDUST_HOME: tempDir("stardust-page-") }, timeoutMs: 50 });
  assert.deepEqual(await page.done, []);
  await assert.rejects(send(page.url));
});
