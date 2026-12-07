import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { linkedFolder, passwordsFromInfisical, type InfisicalRunner } from "../src/infisical.js";
import { tempDir } from "./tmp.js";

const linked = () => {
  const root = tempDir("stardust-infisical-");
  writeFileSync(path.join(root, ".infisical.yaml"), "workspaceId: x\n");
  const inner = path.join(root, "clusters");
  mkdirSync(inner);
  return { root, inner };
};

test("a folder is linked when it or a parent has the file of infisical init", () => {
  const { root, inner } = linked();
  assert.equal(linkedFolder(inner), root);
  assert.equal(linkedFolder(tempDir("stardust-plain-")), undefined);
});

test("fills only the passwords the environment lacks, from the prod environment by default", async () => {
  const { root, inner } = linked();
  const calls: { args: string[]; cwd: string }[] = [];
  const run: InfisicalRunner = async (args, cwd) => {
    calls.push({ args, cwd });
    return JSON.stringify([{ secretKey: "STARDUST_SECRETS_PASSWORD", secretValue: "a long password from infisical" }, { secretKey: "STARDUST_BACKUP_PASSWORD", secretValue: "*not found*" }]);
  };
  const env: Record<string, string | undefined> = {};
  assert.match((await passwordsFromInfisical(env, inner, run))!, /Took STARDUST_SECRETS_PASSWORD from Infisical \(environment 'prod'\)/);
  assert.equal(env.STARDUST_SECRETS_PASSWORD, "a long password from infisical");
  assert.equal(env.STARDUST_BACKUP_PASSWORD, undefined);
  assert.deepEqual(calls, [{ args: ["secrets", "get", "STARDUST_SECRETS_PASSWORD", "STARDUST_BACKUP_PASSWORD", "--env", "prod", "-o", "json", "--silent"], cwd: root }]);

  const given = { STARDUST_SECRETS_PASSWORD: "typed", STARDUST_BACKUP_PASSWORD: "typed too" };
  assert.equal(await passwordsFromInfisical(given, inner, run), undefined, "nothing to ask when both are set");
  assert.equal(calls.length, 1);
});

test("a failing CLI leaves the environment as it was and says what to do", async () => {
  const { inner } = linked();
  const env: Record<string, string | undefined> = { STARDUST_INFISICAL_ENV: "dev" };
  const note = await passwordsFromInfisical(env, inner, async () => {
    throw new Error("You must be logged in");
  });
  assert.match(note!, /logged in.*infisical login/);
  assert.equal(env.STARDUST_SECRETS_PASSWORD, undefined);
});

test("an unlinked folder never calls the CLI", async () => {
  const note = await passwordsFromInfisical({}, tempDir("stardust-plain-"), async () => assert.fail("called"));
  assert.equal(note, undefined);
});
