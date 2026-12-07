import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { credentialsEnvironment, credentialsFromInfisical, workflowEnvironment, infisicalVars, linkedFolder, type InfisicalRunner } from "../src/infisical.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

const linked = () => {
  const root = tempDir("stardust-infisical-");
  writeFileSync(path.join(root, ".infisical.yaml"), "version: 1\n");
  const inner = path.join(root, "clusters");
  mkdirSync(inner);
  return { root, inner };
};

/** What `infisical export --format json` prints, with some of the fields it adds. */
const exported = (vars: Record<string, string>) => JSON.stringify(Object.entries(vars).map(([key, value]) => ({ key, value, type: "shared", secretPath: "/" })));

test("a folder is linked when it or a parent has the file of infisical init", () => {
  const { root, inner } = linked();
  assert.equal(linkedFolder(inner), root);
  assert.equal(linkedFolder(tempDir("stardust-plain-")), undefined);
});

test("fills what the environment lacks from the linked project, prod by default, and keeps what is set", async () => {
  const { root, inner } = linked();
  const calls: { args: string[]; cwd: string }[] = [];
  const run: InfisicalRunner = async (args, cwd) => {
    calls.push({ args, cwd });
    return exported({ DIGITALOCEAN_TOKEN: "from-infisical", STARDUST_SECRETS_PASSWORD: "a long password from infisical" });
  };
  const env: Record<string, string | undefined> = { DIGITALOCEAN_TOKEN: "typed" };
  assert.match((await credentialsFromInfisical(env, inner, run))!, /environment 'prod'\): took STARDUST_SECRETS_PASSWORD\./);
  assert.equal(env.DIGITALOCEAN_TOKEN, "typed", "what is set wins");
  assert.equal(env.STARDUST_SECRETS_PASSWORD, "a long password from infisical");
  assert.deepEqual(calls, [{ args: ["export", "--env", "prod", "--format", "json", "--silent"], cwd: root }]);
});

test("a failing CLI leaves the environment as it was and says what to do", async () => {
  const { inner } = linked();
  const env: Record<string, string | undefined> = { STARDUST_INFISICAL_ENV: "dev" };
  const note = await credentialsFromInfisical(env, inner, async () => {
    throw new Error("You must be logged in");
  });
  assert.match(note!, /logged in.*infisical login/);
  assert.equal(env.STARDUST_SECRETS_PASSWORD, undefined);
});

test("an unlinked folder never calls the CLI", async () => {
  assert.equal(await credentialsFromInfisical({}, tempDir("stardust-plain-"), async () => assert.fail("called")), undefined);
});

test("an app's variables come from its project, environment and folder, with a digest that follows them", async () => {
  const spec = parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 1 }]
apps:
  - { name: web, image: ghcr.io/acme/web:main, port: 80, infisical: { project: dfabd144-51fb-44da-ac61-a415c293ffb8, environment: dev } }
`);
  const source = spec.apps![0]!.infisical!;
  assert.deepEqual(source, { project: "dfabd144-51fb-44da-ac61-a415c293ffb8", environment: "dev", path: "/" });
  let value = "1";
  const seen: string[][] = [];
  const run: InfisicalRunner = async (args) => {
    seen.push(args);
    return exported({ APP_KEY: value, DB_HOST: "db" });
  };
  const first = await infisicalVars(source, run);
  assert.deepEqual(first.vars, { APP_KEY: "1", DB_HOST: "db" });
  assert.deepEqual(seen[0], ["export", "--projectId", source.project, "--env", "dev", "--path", "/", "--format", "json", "--silent"]);
  value = "2";
  assert.notEqual((await infisicalVars(source, run)).digest, first.digest, "a changed value restarts the app");
  await assert.rejects(infisicalVars(source, async () => { throw new Error("Unauthorized"); }), /Could not read the variables from Infisical dfabd144.*\(dev\).*Unauthorized.*infisical login/);
  assert.throws(() => parseSpec(`name: x\nprovider: digitalocean\nregion: nyc3\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 1 }]\napps: [{ name: web, image: ghcr.io/a/b:c, infisical: { project: goliiive } }]`), /id of the Infisical project/);
});

test("the project of the linked folder is always passed, which a machine identity of a workflow requires", async () => {
  const root = tempDir("stardust-infisical-");
  writeFileSync(path.join(root, ".infisical.json"), JSON.stringify({ workspaceId: "88055f8c-31cd-4771-83b8-5e7f1be99b1d", defaultEnvironment: "prod" }));
  const calls: string[][] = [];
  const run: InfisicalRunner = async (args) => {
    calls.push(args);
    return exported({ DIGITALOCEAN_TOKEN: "t" });
  };
  assert.match((await credentialsFromInfisical({}, root, run))!, /\.infisical\.json, environment 'prod'\): took DIGITALOCEAN_TOKEN/);
  assert.deepEqual(calls[0], ["export", "--projectId", "88055f8c-31cd-4771-83b8-5e7f1be99b1d", "--env", "prod", "--format", "json", "--silent"]);
});

test("each spec reads the Infisical environment it names, and what another gave is taken back", async () => {
  const { inner } = linked();
  const asked: string[] = [];
  const run: InfisicalRunner = async (args) => {
    const environment = args[args.indexOf("--env") + 1]!;
    asked.push(environment);
    return exported(environment === "prod" ? { DIGITALOCEAN_TOKEN: "of-production", STARDUST_CSI_TOKEN: "csi" } : { DIGITALOCEAN_TOKEN: "of-test" });
  };
  const env: Record<string, string | undefined> = { HCLOUD_TOKEN: "typed" };
  assert.match((await credentialsFromInfisical(env, inner, run, "prod"))!, /environment 'prod'\): took DIGITALOCEAN_TOKEN, STARDUST_CSI_TOKEN/);
  assert.equal(await credentialsFromInfisical(env, inner, run, "prod"), undefined, "already loaded: the CLI is not called again");
  assert.match((await credentialsFromInfisical(env, inner, run, "staging"))!, /environment 'staging'\): took DIGITALOCEAN_TOKEN\./);
  assert.equal(env.DIGITALOCEAN_TOKEN, "of-test");
  assert.equal(env.STARDUST_CSI_TOKEN, undefined, "what only production has does not stay for test");
  assert.equal(env.HCLOUD_TOKEN, "typed");
  assert.deepEqual(asked, ["prod", "staging"]);
});

test("when the other environment cannot be read, the tokens of the first do not stay", async () => {
  const { inner } = linked();
  const env: Record<string, string | undefined> = {};
  await credentialsFromInfisical(env, inner, async () => exported({ DIGITALOCEAN_TOKEN: "of-production" }), "prod");
  const note = await credentialsFromInfisical(env, inner, async () => {
    throw new Error("environment not found");
  }, "staging");
  assert.match(note!, /environment 'staging'\): environment not found/);
  assert.equal(env.DIGITALOCEAN_TOKEN, undefined);
});

test("the spec's environment wins over STARDUST_INFISICAL_ENV, which wins over prod", () => {
  assert.equal(credentialsEnvironment("staging", { STARDUST_INFISICAL_ENV: "dev" }), "staging");
  assert.equal(credentialsEnvironment(undefined, { STARDUST_INFISICAL_ENV: "dev" }), "dev");
  assert.equal(credentialsEnvironment(undefined, {}), "prod");
});

test("a workflow is told the Infisical environment only when the spec does not name it", () => {
  assert.equal(workflowEnvironment("staging", {}), undefined);
  assert.equal(workflowEnvironment(undefined, {}), "prod");
  assert.equal(workflowEnvironment(undefined, { STARDUST_INFISICAL_ENV: "dev" }), "dev");
});
