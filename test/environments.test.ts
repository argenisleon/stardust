import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { diffEnvironments, newEnvironment, runEnvironmentCommand } from "../src/environments.js";
import { updateSecretsFile } from "../src/secrets.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

const PW = "a long secrets password";
const TEST = `# The test environment of the shop.
name: shop-test
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
credentials: { infisical: staging }
controlPlane: {}
pools:
  - { name: web, size: small, count: 1 } # one is enough to test
platform:
  storage: true
  postgres: [{ name: main, size: 10, instances: 1 }]
  telemetry: { witness: ../witness.yaml }
apps:
  - name: web
    image: ghcr.io/acme/web:main
    port: 80
    domain: test.shop.example.com
    secrets: secrets/web.env
    database: main
    env: { APP_ENV: staging }
  - name: worker
    image: ghcr.io/acme/worker:main
    infisical: { project: dfabd144-51fb-44da-ac61-a415c293ffb8, environment: staging }
`;

async function repository(): Promise<{ root: string; source: string }> {
  const root = tempDir("stardust-envs-");
  mkdirSync(path.join(root, "test"));
  const source = path.join(root, "test", "stardust.yaml");
  writeFileSync(source, TEST);
  await updateSecretsFile(path.join(root, "test", "secrets", "web.env"), PW, { set: { APP_KEY: "k", STRIPE_KEY: "s" } });
  return { root, source };
}

const prod = (root: string) => ({ name: "shop-prod", folder: path.join(root, "prod"), infisicalEnvironment: "prod", domains: { web: "shop.example.com" } });

test("a new environment is the same cluster with its own name, folder, domain and tokens", async () => {
  const { root, source } = await repository();
  const { file, text } = await newEnvironment(source, prod(root));
  assert.equal(file, path.join(root, "prod", "stardust.yaml"));
  const written = readFileSync(file, "utf8");
  assert.match(written, /^# The test environment of the shop\./, "the comments of the spec are kept");
  assert.match(written, /# one is enough to test/);
  const spec = parseSpec(written);
  assert.equal(spec.name, "shop-prod");
  assert.equal(spec.credentials?.infisical, "prod");
  assert.equal(spec.apps![0]!.domain, "shop.example.com");
  assert.equal(spec.apps![1]!.infisical!.environment, "prod");
  assert.equal(spec.platform!.telemetry!.witness, "../witness.yaml", "the witness is the same file from the new folder");
  assert.equal(spec.pools[0]!.count, 1, "sizes are copied, for the user to change");
  assert.match(text, /web answers at shop\.example\.com/);
  assert.match(text, /pool web: 1 × small/);
  assert.match(text, /secrets\/web\.env does not exist in the new folder; in 'shop-test' it holds APP_KEY, STRIPE_KEY/);
  assert.match(text, /web \(ghcr\.io\/acme\/web:main\).*follow the same tag/);
  assert.match(text, /Databases start empty in 'shop-prod'/);
  assert.equal(readFileSync(source, "utf8"), TEST, "the source is not touched");
});

test("a new environment takes a list of domains for an app, and refuses keeping any of the copy's", async () => {
  const { root, source } = await repository();
  const { file, text } = await newEnvironment(source, { ...prod(root), domains: { web: ["shop.example.com", "www.shop.example.com"] } });
  const spec = parseSpec(readFileSync(file, "utf8"));
  assert.deepEqual(spec.apps![0]!.domains, ["shop.example.com", "www.shop.example.com"]);
  assert.equal(spec.apps![0]!.domain, undefined, "domains replaces domain");
  assert.match(text, /web answers at shop\.example\.com, www\.shop\.example\.com/);

  // From that one with several, back to one: domain again; and none of the copy's may stay.
  const o = { name: "shop-test2", folder: path.join(root, "test2"), infisicalEnvironment: "test2" };
  await assert.rejects(newEnvironment(file, { ...o, domains: { web: ["t2.shop.example.com", "www.shop.example.com"] } }), /web \(www\.shop\.example\.com\) would keep the domain/);
  await assert.rejects(newEnvironment(file, { ...o, domains: { web: [] } }), /Give the domain of web \(shop\.example\.com, www\.shop\.example\.com in 'shop-prod'\)/);
  const back = await newEnvironment(file, { ...o, domains: { web: "t2.shop.example.com" } });
  const one = parseSpec(readFileSync(back.file, "utf8")).apps![0]!;
  assert.deepEqual([one.domain, one.domains], ["t2.shop.example.com", undefined]);
});

test("env-new takes several domains of an app, with commas or --domain repeated", async () => {
  const { root, source } = await repository();
  const log = console.log;
  console.log = () => {};
  try {
    const folder = path.join(root, "prod");
    await runEnvironmentCommand("env-new", source, [], { name: "shop-prod", folder, "infisical-env": "prod", domain: ["web=shop.example.com,www.shop.example.com", "web=acme.example.org"] });
    assert.deepEqual(parseSpec(readFileSync(path.join(folder, "stardust.yaml"), "utf8")).apps![0]!.domains, ["shop.example.com", "www.shop.example.com", "acme.example.org"]);
  } finally {
    console.log = log;
  }
  await assert.rejects(runEnvironmentCommand("env-new", source, [], { name: "x", folder: path.join(root, "x"), "infisical-env": "x", domain: ["shop.example.com"] }), /--domain must be <app>=<domain>/);
});

test("it refuses what would make two environments share something", async () => {
  const { root, source } = await repository();
  const o = prod(root);
  await assert.rejects(newEnvironment(source, { ...o, name: "shop-test" }), /needs a name of its own/);
  await assert.rejects(newEnvironment(source, { ...o, folder: path.join(root, "test") }), /a folder of its own/);
  await assert.rejects(newEnvironment(source, { ...o, domains: {} }), /Give the domain of web \(test\.shop\.example\.com in 'shop-test'\)/);
  await assert.rejects(newEnvironment(source, { ...o, domains: { web: "test.shop.example.com" } }), /would keep the domain/);
  await assert.rejects(newEnvironment(source, { ...o, domains: { web: "shop.example.com", api: "x.example.com" } }), /api, which is not an app/);
  await assert.rejects(newEnvironment(source, { ...o, infisicalEnvironment: undefined }), /Give the one of 'shop-prod'/);
  await assert.rejects(newEnvironment(source, { ...o, infisicalEnvironment: "staging" }), /already takes its tokens/);
  await newEnvironment(source, o);
  await assert.rejects(newEnvironment(source, o), /already exists/);
});

test("a standby section is not copied, and a witness in the folder of the source is reached from the new one", async () => {
  const root = tempDir("stardust-envs-");
  mkdirSync(path.join(root, "test"));
  const source = path.join(root, "test", "stardust.yaml");
  writeFileSync(source, `name: shop-test
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 1 }]
platform: { storage: true }
monitor: { witness: witness.yaml }
standby: { of: main.yaml, databases: [main] }
`);
  const { file, text } = await newEnvironment(source, { name: "shop-prod", folder: path.join(root, "prod") });
  const spec = parseSpec(readFileSync(file, "utf8"));
  assert.equal(spec.standby, undefined);
  assert.deepEqual(spec.monitor, { witness: "../test/witness.yaml" });
  assert.match(text, /standby section was left out/);
});

test("the difference of two environments: the spec, the names of the variables, and what they share", async () => {
  const { root, source } = await repository();
  const { file } = await newEnvironment(source, prod(root));
  writeFileSync(file, readFileSync(file, "utf8").replace("count: 1", "count: 3") + "  - { name: cron, image: ghcr.io/acme/cron:main }\n");
  await updateSecretsFile(path.join(root, "prod", "secrets", "web.env"), PW, { set: { APP_KEY: "k", SENTRY_DSN: "d" } });
  const names = async (s: { environment: string }) => (s.environment === "prod" ? ["QUEUE"] : ["QUEUE", "MAIL_KEY"]);
  const out = await diffEnvironments(source, file, names);
  assert.match(out, /only 'shop-prod' has apps\.cron/);
  assert.doesNotMatch(out, /apps\.cron\.image/, "what only one has is said once");
  assert.match(out, /pools\.web\.count: 1 in 'shop-test', 3 in 'shop-prod'/);
  assert.match(out, /apps\.web\.domain: test\.shop\.example\.com in 'shop-test', shop\.example\.com in 'shop-prod'/);
  assert.match(out, /credentials\.infisical: staging in 'shop-test', prod in 'shop-prod'/);
  assert.match(out, /web: 'shop-prod' lacks STRIPE_KEY; 'shop-test' lacks SENTRY_DSN\./);
  assert.match(out, /worker: 'shop-prod' lacks MAIL_KEY\./);
  assert.match(out, /web runs ghcr\.io\/acme\/web:main in both/);
  assert.doesNotMatch(out, /Both take their tokens/);
  assert.doesNotMatch(out, /\bk\b|"s"/, "never a value");
});

test("two environments that share by mistake are told so, and a failing Infisical is a note, not an error", async () => {
  const { root, source } = await repository();
  mkdirSync(path.join(root, "copy"));
  const copy = path.join(root, "copy", "stardust.yaml");
  writeFileSync(copy, TEST.replace("shop-test", "shop-copy").replace("web:main", `web:${"a".repeat(40)}`));
  const out = await diffEnvironments(source, copy, async () => {
    throw new Error("You must be logged in");
  });
  assert.match(out, /Both take their tokens from the Infisical environment 'staging'/);
  assert.match(out, /web has the domain test\.shop\.example\.com in both/);
  assert.match(out, /worker reads the same variables in Infisical in both/);
  assert.match(out, /web: 'shop-copy' lacks APP_KEY, STRIPE_KEY; in 'shop-copy', secrets\/web\.env does not exist yet\./);
  assert.match(out, /worker: in 'shop-test', You must be logged in/);
  assert.match(out, /worker runs ghcr\.io\/acme\/worker:main in both/);
  assert.doesNotMatch(out, /web runs/, "an image pinned to a commit is promoted on purpose");
});
