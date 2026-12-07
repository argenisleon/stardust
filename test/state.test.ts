import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tempDir } from "./tmp.js";
import path from "node:path";
import { test } from "node:test";
import { compile } from "../src/compile.js";
import * as engine from "../src/engine.js";
import { parseSpec } from "../src/spec.js";
import * as state from "../src/state.js";

test("the backend block points at a secret named after the cluster", () => {
  assert.equal(state.backendBlock("demo", "local"), undefined);
  assert.deepEqual(state.backendBlock("demo", "kubernetes"), { kubernetes: { secret_suffix: "demo", namespace: "kube-system", config_path: "kubeconfig" } });
  assert.deepEqual(state.backendBlock("demo", "in-cluster"), { kubernetes: { secret_suffix: "demo", namespace: "kube-system", in_cluster_config: true } });
  const spec = parseSpec('name: demo\nprovider: hetzner\nregion: nbg1\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}');
  assert.equal((compile(spec) as any).terraform.backend, undefined);
  assert.ok((compile(spec, undefined, state.backendBlock("demo", "kubernetes")) as any).terraform.backend.kubernetes);
});

test("waits for a Kubernetes API that is still starting, but not forever", async () => {
  let clock = 0;
  const options = { timeoutMs: 60_000, sleep: async (ms: number) => void (clock += ms), now: () => clock };
  let calls = 0;
  assert.equal(await engine.waitForApi(async () => { if (++calls < 4) throw new Error("connection refused"); }, options), true);
  assert.equal(calls, 4);

  clock = 0;
  assert.equal(await engine.waitForApi(async () => { throw new Error("connection refused"); }, options), false);
  assert.ok(clock >= 60_000);

  calls = 0;
  assert.equal(await engine.waitForApi(async () => { calls++; throw new engine.EngineError("kubectl not found ('kubectl')."); }, options), false);
  assert.equal(calls, 1, "no point in waiting without kubectl");
});

// These run against a real Kubernetes API (for example kube-apiserver from envtest).
const kubeconfig = process.env.STARDUST_TEST_KUBECONFIG;
const tofuBin = process.env.STARDUST_TOFU ?? "tofu";
let hasTofu = true;
try {
  execFileSync(tofuBin, ["version"], { stdio: "ignore" });
} catch {
  hasTofu = false;
}
const skip = (!kubeconfig || !hasTofu) && "needs STARDUST_TEST_KUBECONFIG and OpenTofu";

/** A stand-in cluster: one resource, with the same backend handling as a real one. */
function standIn(name: string) {
  const dir = tempDir("stardust-state-");
  if (kubeconfig) copyFileSync(kubeconfig, path.join(dir, "kubeconfig"));
  const rewrite = async () => {
    const backend = state.backendBlock(name, await state.backendOf(dir));
    writeFileSync(path.join(dir, "main.tf.json"), JSON.stringify({ terraform: backend ? { backend } : {}, resource: { terraform_data: { node: { input: name } } } }));
  };
  const resources = async () => (JSON.parse(await engine.tofu(dir, ["state", "pull"])) as { resources: unknown[] }).resources.length;
  return { dir, rewrite, resources };
}

test("state moves into the cluster, back to disk, and can be restored from the copy", { skip }, async () => {
  const { dir, rewrite, resources } = standIn(`t${Date.now()}`);
  await rewrite();
  await engine.tofu(dir, ["init", "-input=false", "-no-color"]);
  await engine.tofu(dir, ["apply", "-auto-approve", "-input=false", "-no-color"]);
  assert.equal(await state.backendOf(dir), "local");

  await state.moveToCluster(dir, engine.tofu, rewrite);
  assert.equal(await state.backendOf(dir), "kubernetes");
  assert.ok(!existsSync(path.join(dir, "terraform.tfstate")), "no stale state is left on disk");
  assert.equal(JSON.parse(readFileSync(path.join(dir, "state-backup.json"), "utf8")).resources.length, 1);
  assert.equal(await resources(), 1, "the state is read back from the cluster");
  assert.match(await engine.tofu(dir, ["plan", "-input=false", "-no-color"]), /No changes/);

  await state.moveToDisk(dir, engine.tofu, rewrite);
  assert.equal(await state.backendOf(dir), "local");
  assert.equal(JSON.parse(readFileSync(path.join(dir, "terraform.tfstate"), "utf8")).resources.length, 1);

  await state.moveToCluster(dir, engine.tofu, rewrite);
  await state.restoreFromBackup(dir, engine.tofu, rewrite);
  assert.equal(await state.backendOf(dir), "local");
  assert.match(await engine.tofu(dir, ["plan", "-input=false", "-no-color"]), /No changes/);
});

test("a cluster that cannot be reached leaves the state on disk, untouched", { skip }, async () => {
  const { dir, rewrite, resources } = standIn(`u${Date.now()}`);
  await rewrite();
  await engine.tofu(dir, ["init", "-input=false", "-no-color"]);
  await engine.tofu(dir, ["apply", "-auto-approve", "-input=false", "-no-color"]);
  writeFileSync(path.join(dir, "kubeconfig"), readFileSync(path.join(dir, "kubeconfig"), "utf8").replace(/(https:[/][/][^s"]+):[0-9]+/, "$1:6449"));
  await assert.rejects(state.moveToCluster(dir, engine.tofu, rewrite));
  assert.equal(await state.backendOf(dir), "local");
  assert.equal(await resources(), 1);
});

test("init finishes a move into the cluster that was cut off, and is plain otherwise", async () => {
  const dir = tempDir("state-init-");
  const calls: string[] = [];
  const tofu = async (_dir: string, args: string[]) => (calls.push(args.join(" ")), args[0] === "state" ? '{"version":4,"resources":[]}' : "");
  await state.init(dir, tofu);
  assert.deepEqual(calls, ["init -input=false -no-color"]);

  // The marker was written and the process stopped before the state on disk was moved.
  writeFileSync(path.join(dir, "backend.json"), '{"backend":"kubernetes"}\n');
  writeFileSync(path.join(dir, "terraform.tfstate"), '{"version":4,"resources":[{}]}');
  calls.length = 0;
  await state.init(dir, tofu);
  assert.deepEqual(calls, ["init -input=false -no-color -migrate-state -force-copy", "state pull"]);
  assert.ok(!existsSync(path.join(dir, "terraform.tfstate")));
  assert.ok(existsSync(path.join(dir, "state-backup.json")));

  // Once moved, a plain init again.
  calls.length = 0;
  await state.init(dir, tofu);
  assert.deepEqual(calls, ["init -input=false -no-color"]);
});
