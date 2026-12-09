import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkInfisicalSources, checkSecretsFiles, infisicalReason } from "../src/app-vars-check.js";
import { cliFailure, type InfisicalRunner } from "../src/infisical.js";
import { credentialsVerdict } from "../src/plan-checks.js";
import { changeSecrets } from "../src/secrets.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

const PASSWORD = "a password of sixteen";
const PROJECT = "d9e38bac-fac0-40ee-8657-3f869de895f9";

const spec = (apps: string) => parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 1 }]
apps:
${apps}`);

/** A folder with secrets/<name>.env for each name, made with this password. */
function folder(files: Record<string, Record<string, string>>): string {
  const dir = tempDir("stardust-app-vars-");
  mkdirSync(path.join(dir, "secrets"));
  for (const [name, vars] of Object.entries(files)) writeFileSync(path.join(dir, "secrets", `${name}.env`), changeSecrets(undefined, PASSWORD, { set: vars }).text);
  return dir;
}

const env = { STARDUST_SECRETS_PASSWORD: PASSWORD };

test("secrets files: one line for all the apps, counting variables and never showing a value", async () => {
  const dir = folder({ core: { APP_KEY: "very-secret-value", DB_PASSWORD: "another-one" } });
  const s = spec(`  - { name: core, image: ghcr.io/a/core:1, secrets: secrets/core.env }\n  - { name: worker, image: ghcr.io/a/core:1, secrets: secrets/core.env }\n  - { name: web, image: docker.io/library/nginx:1.29 }`);
  const [r, ...rest] = await checkSecretsFiles(s, dir, env);
  assert.equal(rest.length, 0);
  assert.equal(r!.name, "secrets files");
  assert.equal(r!.status, "ok");
  assert.match(r!.detail, /Apps 'core', 'worker': secrets\/core\.env opens, 2 variables\./);
  assert.doesNotMatch(r!.detail, /very-secret-value|another-one/);
});

test("secrets files: a file that does not exist fails, naming the app, the file and how to create it", async () => {
  const dir = folder({});
  const [r] = await checkSecretsFiles(spec(`  - { name: cupones-core, image: ghcr.io/a/core:1, secrets: secrets/cupones-core.env }`), dir, env);
  assert.equal(r!.status, "failed");
  assert.match(r!.detail, /App 'cupones-core': secrets\/cupones-core\.env does not exist in .*app_secrets_edit \(secrets-set/);
  const verdict = credentialsVerdict([r!]);
  assert.match(verdict.refusal ?? "", /Not planned: 1 .*secrets files: failed/s, "plan refuses it");
});

test("secrets files: a wrong or missing password fails and says which", async () => {
  const dir = folder({ core: { APP_KEY: "x" } });
  const s = spec(`  - { name: core, image: ghcr.io/a/core:1, secrets: secrets/core.env }`);
  const [wrong] = await checkSecretsFiles(s, dir, { STARDUST_SECRETS_PASSWORD: "not the password at all" });
  assert.equal(wrong!.status, "failed");
  assert.match(wrong!.detail, /STARDUST_SECRETS_PASSWORD does not open it.*credentials/);
  const [unset] = await checkSecretsFiles(s, dir, {});
  assert.equal(unset!.status, "failed");
  assert.match(unset!.detail, /STARDUST_SECRETS_PASSWORD is not set/);
});

test("secrets files: an empty file is a warning, and apps without secrets give no line", async () => {
  const dir = folder({ core: {} });
  const [r] = await checkSecretsFiles(spec(`  - { name: core, image: ghcr.io/a/core:1, secrets: secrets/core.env }`), dir, env);
  assert.equal(r!.status, "warning");
  assert.match(r!.detail, /holds no variables/);
  assert.deepEqual(await checkSecretsFiles(spec(`  - { name: web, image: docker.io/library/nginx:1.29 }`), dir, env), []);
});

/** A fake infisical CLI: what each environment holds, or the error it prints. */
const cli = (by: Record<string, Record<string, string> | Error>): { run: InfisicalRunner; calls: string[][] } => {
  const calls: string[][] = [];
  const run: InfisicalRunner = async (args) => {
    calls.push(args);
    const held = by[args[args.indexOf("--env") + 1]!];
    if (held instanceof Error) throw held;
    if (!held) throw new Error("Response Code: 404 Not Found Message: Folder with path '/' in environment 'x' was not found.");
    return JSON.stringify(Object.entries(held).map(([key, value]) => ({ key, value })));
  };
  return { run, calls };
};

const infisicalApp = (name: string, environment: string, project = PROJECT) => `  - { name: ${name}, image: ghcr.io/a/${name}:1, infisical: { project: ${project}, environment: ${environment} } }`;

test("infisical: each project and environment is read once, with the variables counted", async () => {
  const { run, calls } = cli({ prod: { APP_KEY: "very-secret-value", QUEUE: "q" } });
  const [r] = await checkInfisicalSources(spec([infisicalApp("core", "prod"), infisicalApp("worker", "prod")].join("\n")), run);
  assert.equal(r!.name, "infisical");
  assert.equal(r!.status, "ok");
  assert.match(r!.detail, new RegExp(`Apps 'core', 'worker': Infisical ${PROJECT} \\(prod\\) can be read, 2 variables\\.`));
  assert.doesNotMatch(r!.detail, /very-secret-value/);
  assert.equal(calls.length, 1);
});

test("infisical: an empty environment is a warning (seen with dev of goliiive-cupones-core)", async () => {
  const { run } = cli({ dev: {} });
  const [r] = await checkInfisicalSources(spec(infisicalApp("core", "dev")), run);
  assert.equal(r!.status, "warning");
  assert.match(r!.detail, /\(dev\) is empty; the app would start with none of its variables/);
  assert.deepEqual(credentialsVerdict([r!]).refusal, undefined, "plan goes on with it");
});

test("infisical: a project, environment or session that does not work fails with the reason", async () => {
  const cases: Array<[string, RegExp]> = [
    ["Response Code: 404 Not Found Message: Project with ID '00000000-0000-0000-0000-000000000000' not found during bot lookup.", /project was not found/],
    ["Response Code: 404 Not Found Message: Folder with path '/' in environment 'nope' was not found.", /environment or the folder was not found/],
    ["Response Code: 403 Forbidden Message: The provided access token is malformed.", /not logged in.*infisical login/],
    ["Failed to automatically trigger login flow. Please run [infisical login] manually to login.", /not logged in/],
    ["Response Code: 403 Forbidden Message: You are not allowed to read secrets", /no access/],
    ["the infisical CLI is not installed", /not installed/],
  ];
  for (const [said, reason] of cases) {
    const { run } = cli({ prod: new Error(said) });
    const [r] = await checkInfisicalSources(spec(infisicalApp("core", "prod")), run);
    assert.equal(r!.status, "failed", said);
    assert.match(r!.detail, new RegExp(`App 'core': Infisical ${PROJECT} \\(prod\\) cannot be read: `));
    assert.match(r!.detail, reason, said);
  }
});

test("infisical: not reaching it at all is a warning, which plan does not stop for", async () => {
  const { run } = cli({ prod: new Error("Get \"https://app.infisical.com/api\": dial tcp: lookup app.infisical.com: no such host") });
  const [r] = await checkInfisicalSources(spec(infisicalApp("core", "prod")), run);
  assert.equal(r!.status, "warning");
  assert.match(r!.detail, /could not be reached/);
  assert.equal(credentialsVerdict([r!]).refusal, undefined);
  assert.equal(infisicalReason("connection refused").reached, false);
});

test("infisical: one failed source fails the line, and the others still show", async () => {
  const { run } = cli({ prod: { A: "1" } });
  const [r] = await checkInfisicalSources(spec([infisicalApp("core", "prod"), infisicalApp("api", "staging")].join("\n")), run);
  assert.equal(r!.status, "failed");
  assert.match(r!.detail, /'core'.*can be read, 1 variable\..*'api'.*\(staging\) cannot be read/);
});

test("the CLI's error keeps the HTTP code and message, which hold the reason, not its last lines", () => {
  const stderr = [
    "Request: GET https://app.infisical.com/api/v4/secrets?environment=nope",
    "Response Code: 404 Not Found",
    "Message: Folder with path '/' in environment 'nope' was not found.",
    "  • Unable to fetch secrets",
    "",
    "If this issue continues, get support at https://infisical.com/slack",
  ].join("\n");
  assert.equal(cliFailure(stderr, "exit 1"), "Response Code: 404 Not Found Message: Folder with path '/' in environment 'nope' was not found.");
  assert.equal(cliFailure("one\ntwo\nthree\nfour", "exit 1"), "two three four");
  assert.equal(cliFailure("", "exit 1"), "exit 1");
});
