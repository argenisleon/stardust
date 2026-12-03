// Lists the test files itself: npm on Windows does not expand test/*.test.ts, and neither does Node 20.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { register } from "tsx/esm/api";

/**
 * Keeps the providers on disk, so `tofu init` does not ask the registry on
 * every test. The versions stay as downloaded until a constraint changes or
 * node_modules/.cache/stardust-providers is deleted.
 */
async function providerMirror() {
  const tofu = process.env.STARDUST_TOFU ?? "tofu";
  if (process.env.TF_CLI_CONFIG_FILE || spawnSync(tofu, ["version"]).status !== 0) return undefined;
  register();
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
const files = readdirSync("test").filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`);
const { status } = spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], {
  stdio: "inherit",
  env: mirror ? { ...process.env, TF_CLI_CONFIG_FILE: mirror } : process.env,
});
process.exit(status ?? 1);
