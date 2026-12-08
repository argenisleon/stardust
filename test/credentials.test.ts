import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { changeCredentials, credentialsFile, loadCredentials, savedNames } from "../src/credentials.js";
import { formatRequirements, requirements } from "../src/requirements.js";
import { changeSecrets } from "../src/secrets.js";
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

/** An environment of its own: a home with no credentials yet, and the password. */
const fresh = (more: Record<string, string> = {}): Record<string, string | undefined> => ({ STARDUST_HOME: tempDir("stardust-cred-"), STARDUST_SECRETS_PASSWORD: PW, ...more });

test("kept credentials are encrypted outside the repository, and loaded into the environment", async () => {
  const env = fresh();
  const out = await changeCredentials(spec, { set: { DIGITALOCEAN_TOKEN: "dop_v1_deploy", STARDUST_CSI_TOKEN: "dop_v1_volumes" } }, env);
  assert.match(out, /added DIGITALOCEAN_TOKEN, STARDUST_CSI_TOKEN/);
  assert.ok(!out.includes("dop_v1"));
  const file = credentialsFile("shop", env);
  assert.ok(file.startsWith(env.STARDUST_HOME!) && file.endsWith("shop.enc"));
  const text = await readFile(file, "utf8");
  assert.ok(!text.includes("dop_v1"), "the values are encrypted");
  assert.deepEqual(await savedNames(spec, { STARDUST_HOME: env.STARDUST_HOME }), ["DIGITALOCEAN_TOKEN", "STARDUST_CSI_TOKEN"], "names are readable without the password");

  const later = { STARDUST_HOME: env.STARDUST_HOME, STARDUST_SECRETS_PASSWORD: PW } as Record<string, string | undefined>;
  assert.deepEqual(await loadCredentials(spec, later), ["DIGITALOCEAN_TOKEN", "STARDUST_CSI_TOKEN"]);
  assert.equal(later.DIGITALOCEAN_TOKEN, "dop_v1_deploy");
  assert.equal(later.STARDUST_CSI_TOKEN, "dop_v1_volumes");
});

test("the environment wins, and the password is only needed for what it lacks", async () => {
  const env = fresh();
  await changeCredentials(spec, { set: { DIGITALOCEAN_TOKEN: "saved", STARDUST_CSI_TOKEN: "saved-csi" } }, env);
  const given = { STARDUST_HOME: env.STARDUST_HOME, DIGITALOCEAN_TOKEN: "from-env", STARDUST_CSI_TOKEN: "csi-env" } as Record<string, string | undefined>;
  assert.deepEqual(await loadCredentials(spec, given), [], "nothing to take, so no password asked");
  assert.equal(given.DIGITALOCEAN_TOKEN, "from-env");

  const partial = { STARDUST_HOME: env.STARDUST_HOME, DIGITALOCEAN_TOKEN: "from-env", STARDUST_SECRETS_PASSWORD: PW } as Record<string, string | undefined>;
  assert.deepEqual(await loadCredentials(spec, partial), ["STARDUST_CSI_TOKEN"]);
  assert.equal(partial.DIGITALOCEAN_TOKEN, "from-env");
});

test("without the password, or with a wrong one, it says what is kept and where", async () => {
  const env = fresh();
  await changeCredentials(spec, { set: { STARDUST_CSI_TOKEN: "csi" } }, env);
  await assert.rejects(loadCredentials(spec, { STARDUST_HOME: env.STARDUST_HOME }), /STARDUST_CSI_TOKEN is kept in .*shop\.enc; to use it, STARDUST_SECRETS_PASSWORD/);
  await assert.rejects(loadCredentials(spec, { STARDUST_HOME: env.STARDUST_HOME, STARDUST_SECRETS_PASSWORD: "another long password" }), /password/i);
  await assert.rejects(changeCredentials(spec, { set: { STARDUST_CSI_TOKEN: "x" } }, { STARDUST_HOME: env.STARDUST_HOME }), /To keep credentials, STARDUST_SECRETS_PASSWORD/);
});

test("only the credentials the spec uses can be kept or loaded", async () => {
  const env = fresh();
  await assert.rejects(changeCredentials(spec, { set: { PATH: "/tmp/evil" } }, env), /does not use PATH/);
  await assert.rejects(changeCredentials(spec, { set: { HCLOUD_TOKEN: "x" } }, env), /does not use HCLOUD_TOKEN/);
  await assert.rejects(changeCredentials(spec, { set: { STARDUST_SECRETS_PASSWORD: PW } }, env), /does not use STARDUST_SECRETS_PASSWORD/, "the password is never kept with what it opens");
  await assert.rejects(changeCredentials(spec, { set: { DIGITALOCEAN_TOKEN: "  " } }, env), /Empty value/);

  // A file changed by hand cannot set other variables either.
  const file = credentialsFile("shop", env);
  await changeCredentials(spec, { set: { DIGITALOCEAN_TOKEN: "ok" } }, env);
  await writeFile(file, changeSecrets(await readFile(file, "utf8"), PW, { set: { PATH: "/tmp/evil" } }).text);
  const target = { STARDUST_HOME: env.STARDUST_HOME, STARDUST_SECRETS_PASSWORD: PW } as Record<string, string | undefined>;
  assert.deepEqual(await loadCredentials(spec, target), ["DIGITALOCEAN_TOKEN"]);
  assert.equal(target.PATH, undefined);
});

test("credentials can be forgotten, and the listing tells saved from set and missing", async () => {
  const env = fresh();
  await changeCredentials(spec, { set: { DIGITALOCEAN_TOKEN: "a", STARDUST_CSI_TOKEN: "b" } }, env);
  assert.match(await changeCredentials(spec, { unset: ["STARDUST_CSI_TOKEN"] }, env), /removed STARDUST_CSI_TOKEN/);
  const saved = await savedNames(spec, env);
  assert.deepEqual(saved, ["DIGITALOCEAN_TOKEN"]);
  const out = formatRequirements(requirements(spec), {}, saved);
  assert.match(out, /DIGITALOCEAN_TOKEN \[saved\]/);
  assert.match(out, /Missing: STARDUST_CSI_TOKEN\.$/);
  assert.deepEqual(await loadCredentials(spec, { STARDUST_HOME: tempDir("stardust-cred-") }), [], "no file: nothing to load and no password needed");
});

test("the token one cluster kept is never used on another that kept none", async () => {
  const env = fresh();
  const other = parseSpec(`
name: shop-test
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 1 }]`);
  await changeCredentials(spec, { set: { DIGITALOCEAN_TOKEN: "of-production" } }, env);
  // One process, as the MCP server: first production, then test.
  const session = { STARDUST_HOME: env.STARDUST_HOME, STARDUST_SECRETS_PASSWORD: PW } as Record<string, string | undefined>;
  assert.deepEqual(await loadCredentials(spec, session), ["DIGITALOCEAN_TOKEN"]);
  assert.deepEqual(await loadCredentials(other, session), []);
  assert.equal(session.DIGITALOCEAN_TOKEN, undefined, "test kept no token: it has none, instead of production's");
  await changeCredentials(other, { set: { DIGITALOCEAN_TOKEN: "of-test" } }, env);
  await loadCredentials(other, session);
  assert.equal(session.DIGITALOCEAN_TOKEN, "of-test");
  await loadCredentials(spec, session);
  assert.equal(session.DIGITALOCEAN_TOKEN, "of-production");

  const typed = { ...session, DIGITALOCEAN_TOKEN: "typed" };
  await loadCredentials(spec, typed);
  await loadCredentials(other, typed);
  assert.equal(typed.DIGITALOCEAN_TOKEN, "typed", "what the person set stays");
});
