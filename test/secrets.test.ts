import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { APPS, appEnvs, appManifests, deployApps, previewApps } from "../src/apps.js";
import { changeSecrets, decryptSecrets, secretNames, secretsPassword, updateSecretsFile } from "../src/secrets.js";
import { parseSpec } from "../src/spec.js";

const PW = "a long secrets password";
const DIGEST = `sha256:${"a".repeat(64)}`;

const spec = (apps: string) => parseSpec(`
name: demo
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
apps:
${apps}`);

const b64 = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Buffer.from(v).toString("base64")]));
const dbSecret = JSON.stringify({ metadata: { resourceVersion: "42" }, data: b64({ username: "app", password: "dbpw", dbname: "app", host: "shop.databases.svc.cluster.local", port: "3306", uri: "mysql://app:dbpw@shop.databases.svc.cluster.local:3306/app" }) });

function cluster(db = "") {
  const calls: { args: string[]; stdin?: string }[] = [];
  const run = async (args: string[], stdin?: string) => {
    calls.push({ args, stdin });
    if (args[0] === "get" && args[1] === "secret" && args[2]?.endsWith("-app")) return db;
    if (args[0] === "get" && args.includes("-o") && args.includes("json")) return JSON.stringify({ items: [] });
    return "";
  };
  return { run, calls };
}

const registry = async (url: string) =>
  url.includes("/token?") ? Response.json({ token: "t" }) : new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } });

test("values are encrypted one by one, bound to their names, and names stay readable", () => {
  const { text } = changeSecrets(undefined, PW, { set: { API_KEY: "s3cret", EMPTY: "", MULTI: "a\nb ñ €" } });
  assert.ok(!text.includes("s3cret") && !text.includes("ñ"));
  assert.deepEqual(secretNames(text), ["API_KEY", "EMPTY", "MULTI"]);
  assert.deepEqual(decryptSecrets(text, PW), { API_KEY: "s3cret", EMPTY: "", MULTI: "a\nb ñ €" });
  assert.throws(() => decryptSecrets(text, "another long password"), /does not open/);

  // A value moved to another name is refused, not given to the wrong variable.
  const lines = text.split("\n");
  const value = (name: string) => lines.find((l) => l.startsWith(`${name}=`))!.split("=").slice(1).join("=");
  const swapped = text.replace(`API_KEY=${value("API_KEY")}`, `API_KEY=${value("MULTI")}`);
  assert.throws(() => decryptSecrets(swapped, PW), /API_KEY .* damaged, or was moved/);
  assert.throws(() => decryptSecrets("API_KEY=enc:abc", PW), /not a file of stardust secrets/);
});

test("changing one value leaves the others byte for byte, so the diff shows only it", () => {
  const first = changeSecrets(undefined, PW, { set: { A: "1", B: "2" } }).text;
  const second = changeSecrets(first, PW, { set: { A: "1", B: "3", C: "4" }, unset: ["missing"] });
  assert.deepEqual([second.added, second.changed, second.removed], [["C"], ["B"], []]);
  const line = (text: string, name: string) => text.split("\n").find((l) => l.startsWith(`${name}=`));
  assert.equal(line(second.text, "A"), line(first, "A"));
  assert.notEqual(line(second.text, "B"), line(first, "B"));
  assert.equal(second.text.split("\n")[0], first.split("\n")[0], "same salt and check");
  const third = changeSecrets(second.text, PW, { unset: ["A"] });
  assert.deepEqual(third.removed, ["A"]);
  assert.deepEqual(decryptSecrets(third.text, PW), { B: "3", C: "4" });
  assert.throws(() => changeSecrets(first, "another long password", { set: { A: "x" } }), /does not open/);
  assert.throws(() => changeSecrets(undefined, PW, { set: { "BAD-NAME": "x" } }), /not a variable name/);
  assert.throws(() => secretsPassword({ STARDUST_SECRETS_PASSWORD: "short" }), /at least 16/);
});

test("the spec points apps at a secrets file inside its folder and at a database", () => {
  const s = spec("  - { name: web, image: ghcr.io/acme/shop, port: 80, secrets: secrets/shop.env, database: shop }");
  assert.deepEqual([s.apps![0]!.secrets, s.apps![0]!.database], ["secrets/shop.env", "shop"]);
  for (const bad of ["/etc/shop.env", "../shop.env", "C:\\\\shop.env", "a/../../b"]) {
    assert.throws(() => spec(`  - { name: web, image: ghcr.io/acme/shop, port: 80, secrets: '${bad}' }`), /inside the folder of the spec/, bad);
  }
});

test("deploying gives each app its file and its database, and restarts it when either changes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "stardust-secrets-"));
  await updateSecretsFile(path.join(dir, "secrets", "shop.env"), PW, { set: { API_KEY: "s3cret", DB_HOST: "old-host" } });
  const s = spec([
    "  - { name: web, image: ghcr.io/acme/shop, port: 80, secrets: secrets/shop.env, database: shop }",
    "  - { name: jobs, image: ghcr.io/acme/shop, command: [work], secrets: secrets/shop.env }",
    "  - { name: plain, image: ghcr.io/acme/shop, port: 80 }",
  ].join("\n"));
  const c = cluster(dbSecret);
  const envs = await appEnvs(s.apps!, c.run, { baseDir: dir, secretsPassword: PW });
  assert.deepEqual([...envs.keys()], ["web", "jobs"]);
  assert.equal(envs.get("web")!.vars.DB_HOST, "shop.databases.svc.cluster.local", "the database wins over the file");
  assert.equal(envs.get("web")!.vars.API_KEY, "s3cret");
  assert.equal(envs.get("jobs")!.vars.DB_HOST, "old-host");
  assert.match(envs.get("web")!.digest, /^[0-9a-f]{16}-shop\.42$/);

  const out = await deployApps(s, c.run, { baseDir: dir, secretsPassword: PW, fetch: registry as any, sleep: async () => {} });
  assert.match(out, /web: .*secrets from secrets\/shop\.env, database shop/);
  const saved = c.calls.find((x) => x.args[0] === "apply" && x.args[1] === "--server-side")!;
  const items = JSON.parse(saved.stdin!).items;
  assert.deepEqual(items.map((i: any) => i.metadata.name), ["web-env", "jobs-env"]);
  assert.equal(Buffer.from(items[0].data.API_KEY, "base64").toString(), "s3cret");
  // Saved before the apps that read them are applied.
  const appsApplied = c.calls.findIndex((x) => x.stdin?.includes('"kind":"Deployment","metadata":{"name":"web"'));
  assert.ok(c.calls.indexOf(saved) < appsApplied);
  const web = JSON.parse(c.calls[appsApplied]!.stdin!).items.find((i: any) => i.kind === "Deployment" && i.metadata.name === "web");
  assert.equal(web.spec.template.metadata.annotations[APPS.envAnnotation], envs.get("web")!.digest);
  assert.equal((appManifests(s.apps![2]!, "x")[0] as any).spec.template.metadata.annotations, undefined);

  // Another value: another digest, so the pods are replaced.
  const before = await readFile(path.join(dir, "secrets", "shop.env"), "utf8");
  await updateSecretsFile(path.join(dir, "secrets", "shop.env"), PW, { set: { API_KEY: "rotated" } });
  const after = await appEnvs(s.apps!, c.run, { baseDir: dir, secretsPassword: PW });
  assert.notEqual(after.get("web")!.digest, envs.get("web")!.digest);
  assert.notEqual(before, await readFile(path.join(dir, "secrets", "shop.env"), "utf8"));
});

test("nothing changes when a secret cannot be read, and the preview says why without values", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "stardust-secrets-"));
  const s = spec("  - { name: web, image: ghcr.io/acme/shop, port: 80, secrets: secrets/shop.env, database: shop }");
  const c = cluster("");
  await assert.rejects(deployApps(s, c.run, { baseDir: dir, secretsPassword: PW, fetch: registry as any }), /does not exist\. Create it with secrets-set/);
  assert.ok(!c.calls.some((x) => x.args[0] === "apply"), "nothing applied");
  await writeFile(path.join(dir, "x.env"), changeSecrets(undefined, PW, { set: { A: "1" } }).text);
  const s2 = spec("  - { name: web, image: ghcr.io/acme/shop, port: 80, secrets: x.env, database: shop }");
  await assert.rejects(appEnvs(s2.apps!, c.run, { baseDir: dir, secretsPassword: PW }), /does not have\. Create it with mysql-create/);
  await assert.rejects(appEnvs(s2.apps!, c.run, { secretsPassword: PW }), /from the folder of its spec/);

  const ok = cluster(dbSecret);
  const preview = await previewApps(s2, ok.run, { baseDir: dir, secretsPassword: PW });
  assert.match(preview, /Would give web 7 secret variable\(s\): A, DATABASE_URL, DB_DATABASE/);
  assert.ok(!preview.includes("dbpw"));
  assert.match(await previewApps(s2, ok.run, { baseDir: dir, secretsPassword: "another long password" }), /warning: the secret variables could not be read[^\n]*does not open/);
});
