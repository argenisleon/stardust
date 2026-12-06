import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { changeCredentials, credentialsFile, keyOf, loadCredentials, savedNames } from "../src/credentials.js";
import { parseWitness } from "../src/witness/spec.js";
import { tempDir } from "./tmp.js";

const PW = "a long credentials password";
const w = parseWitness(`
witness:
  name: guard
  provider: digitalocean
  region: sfo3`);

test("a witness keeps its token in a file of its own, which a cluster of the same name never reads", async () => {
  const env: Record<string, string | undefined> = { STARDUST_HOME: tempDir("stardust-wcred-"), STARDUST_SECRETS_PASSWORD: PW };
  assert.equal(keyOf(w), "witness-guard");
  await changeCredentials(w, { set: { DIGITALOCEAN_TOKEN: "dop_v1_witness" } }, env);
  assert.ok(existsSync(credentialsFile("witness-guard", env)));
  assert.ok(!existsSync(credentialsFile("guard", env)));
  assert.deepEqual(await savedNames(w, env), ["DIGITALOCEAN_TOKEN"]);
  await assert.rejects(changeCredentials(w, { set: { PATH: "/tmp" } }, env), /does not use PATH/);
  const fresh: Record<string, string | undefined> = { STARDUST_HOME: env.STARDUST_HOME, STARDUST_SECRETS_PASSWORD: PW };
  assert.deepEqual(await loadCredentials(w, fresh), ["DIGITALOCEAN_TOKEN"]);
  assert.equal(fresh.DIGITALOCEAN_TOKEN, "dop_v1_witness");
});
