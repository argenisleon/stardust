import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { directAddresses, reachApi, restoreBalancer, withServer } from "../src/api-endpoint.js";

const KUBECONFIG = "apiVersion: v1\nclusters:\n  - cluster:\n      certificate-authority-data: abc\n      server: https://136.82.134.31:443\n    name: shop\n";
const outputs = {
  api_endpoint: { value: "https://136.82.134.31:443" },
  nodes: { value: { "shop-cp-1": "34.60.102.61", "shop-cp-2": "34.66.88.246", "shop-web-1": "35.226.200.45" } },
};

function folder() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "api-endpoint-"));
  const file = path.join(dir, "kubeconfig");
  writeFileSync(file, KUBECONFIG);
  return { dir, file, server: () => /server: (\S+)/.exec(readFileSync(file, "utf8"))![1] };
}

test("only control plane nodes are tried directly, and only when the API goes through a load balancer", () => {
  assert.deepEqual(directAddresses(outputs), ["https://34.60.102.61:6443", "https://34.66.88.246:6443"]);
  assert.deepEqual(directAddresses({ ...outputs, api_endpoint: { value: "https://34.60.102.61:6443" } }), [], "one control plane: the endpoint is the node");
  assert.equal(withServer(KUBECONFIG, "https://1.2.3.4:6443").includes("server: https://1.2.3.4:6443"), true);
});

test("while the load balancer does not answer, apply talks to a control plane node, then puts the balancer back", async () => {
  const f = folder();
  let balancerUp = false;
  // The first node does not answer yet; the second does.
  const answers = async () => (f.server().includes("136.82.134.31") ? balancerUp : f.server().includes("34.66.88.246"));
  const e = { file: f.file, answers, sleep: async () => {} };
  assert.equal(await reachApi(e, outputs), true);
  assert.equal(f.server(), "https://34.66.88.246:6443");
  assert.ok(existsSync(path.join(f.dir, "api-direct")));
  // Still not answering when apply ends: it says so and keeps the node.
  let t = 0;
  assert.match(await restoreBalancer({ ...e, now: () => (t += 60_000) }), /does not answer yet; the kubeconfig of this folder points at https:\/\/34\.66\.88\.246:6443/);
  assert.equal(f.server(), "https://34.66.88.246:6443");
  balancerUp = true;
  assert.equal(await restoreBalancer(e), "");
  assert.equal(f.server(), "https://136.82.134.31:443");
  assert.ok(!existsSync(path.join(f.dir, "api-direct")));
  assert.equal(await restoreBalancer(e), "", "nothing to put back");
});

test("when the load balancer answers at once, the kubeconfig is left as it is", async () => {
  const f = folder();
  assert.equal(await reachApi({ file: f.file, answers: async () => true }, outputs), true);
  assert.equal(f.server(), "https://136.82.134.31:443");
  assert.ok(!existsSync(path.join(f.dir, "api-direct")));
});

test("when nothing answers before the time given, the kubeconfig is left as it was", async () => {
  const f = folder();
  let t = 0;
  assert.equal(await reachApi({ file: f.file, answers: async () => false, sleep: async () => {}, now: () => (t += 60_000) }, outputs, 120_000), false);
  assert.equal(f.server(), "https://136.82.134.31:443");
});
