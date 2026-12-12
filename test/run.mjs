// Prepares the provider mirror, then runs `bun test` with it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Keeps the providers on disk, so `tofu init` does not ask the registry on
 * every test. The versions stay as downloaded until a constraint changes or
 * node_modules/.cache/stardust-providers is deleted.
 */
async function providerMirror() {
  const tofu = process.env.STARDUST_TOFU ?? "tofu";
  if (process.env.TF_CLI_CONFIG_FILE || spawnSync(tofu, ["version"]).status !== 0) return undefined;
  const { compile } = await import("../src/compile.ts");
  const { parseSpec } = await import("../src/spec.ts");
  const required = {};
  for (const f of readdirSync("examples").filter((f) => f.endsWith(".yaml"))) {
    Object.assign(required, compile(parseSpec(readFileSync(path.join("examples", f), "utf8"))).terraform.required_providers);
  }
  const config = JSON.stringify({ terraform: { required_providers: required } });
  const key = createHash("sha256").update(config + process.platform + process.arch).digest("hex").slice(0, 12);
  const dir = path.resolve("node_modules/.cache/stardust-providers", key);
  if (!existsSync(dir)) {
    const tmp = `${dir}.${process.pid}`;
    mkdirSync(tmp, { recursive: true });
    writeFileSync(path.join(tmp, "main.tf.json"), config);
    console.log("# downloading the OpenTofu providers for the tests (once)");
    let ok = false;
    for (let i = 0; i < 4 && !ok; i++) ok = spawnSync(tofu, ["providers", "mirror", "mirror"], { cwd: tmp, stdio: "ignore" }).status === 0;
    if (!ok) {
      rmSync(tmp, { recursive: true, force: true });
      console.log("# could not download them; the tests will ask the registry");
      return undefined;
    }
    renameSync(tmp, dir);
  }
  const file = path.join(dir, "cli.tfrc");
  const mirror = path.join(dir, "mirror").replaceAll("\\", "/");
  writeFileSync(file, `provider_installation {\n  filesystem_mirror {\n    path = ${JSON.stringify(mirror)}\n  }\n}\n`);
  return file;
}

const mirror = await providerMirror();
// What an apply in a test records (the inventory, src/inventory/) must never reach the real ~/.stardust.
const home = mkdtempSync(path.join(tmpdir(), "stardust-home-"));
// Without the variables of a CI runner: stardust acts differently on a GitHub runner (src/ci.ts), and a test must give
// the same result on a laptop and in the checks workflow. The tests of that behavior pass GITHUB_ACTIONS themselves.
const env = { ...process.env, STARDUST_HOME: home };
delete env.GITHUB_ACTIONS;
delete env.CI;
if (mirror) env.TF_CLI_CONFIG_FILE = mirror;
const { status } = spawnSync(process.execPath, ["test", "--no-env-file", ...process.argv.slice(2)], { stdio: "inherit", env });
rmSync(home, { recursive: true, force: true });
process.exit(status ?? 1);
