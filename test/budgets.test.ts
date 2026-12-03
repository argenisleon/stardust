import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BUDGETS_SCRIPT, budgetManifests } from "../src/budgets.js";
import { installCanine } from "../src/canine.js";
import { parseSpec } from "../src/spec.js";

const deployment = (name: string, replicas: number, namespace = "shop") => ({
  metadata: { name, namespace, uid: `uid-${name}` },
  spec: { replicas, selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } } } },
});

/** Runs the real script against a stand-in Kubernetes API. */
async function runScript(deployments: unknown[], budgets: any[], postStatus = 201) {
  const created: any[] = [];
  const deleted: string[] = [];
  let query = "";
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      if (req.headers.authorization !== "Bearer secret") return void res.writeHead(401).end("{}");
      if (req.method === "POST") {
        created.push({ url: req.url, ...JSON.parse(body) });
        return void res.writeHead(postStatus).end("{}");
      }
      if (req.method === "DELETE") {
        deleted.push(req.url!);
        return void res.end("{}");
      }
      if (req.url!.includes("/deployments")) query = decodeURIComponent(req.url!);
      res.end(JSON.stringify({ items: req.url!.includes("/deployments") ? deployments : budgets }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(path.join(tmpdir(), "stardust-budgets-"));
  writeFileSync(path.join(dir, "token"), "secret\n");
  try {
    const code = await new Promise<number>((resolve) => {
      execFile(process.execPath, ["-e", BUDGETS_SCRIPT], {
        env: { ...process.env, KUBE_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, KUBE_TOKEN: path.join(dir, "token") },
      }, (err) => resolve(err ? Number(err.code) : 0));
    });
    return { code, created, deleted, query };
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

test("only Canine deployments with two or more replicas get a budget, which they own", async () => {
  const { code, created, query } = await runScript([deployment("web", 2), deployment("single", 1)], []);
  assert.equal(code, 0);
  assert.match(query, /labelSelector=caninemanaged=true/);
  assert.equal(created.length, 1);
  const [b] = created;
  assert.equal(b.url, "/apis/policy/v1/namespaces/shop/poddisruptionbudgets");
  assert.deepEqual(b.spec, { maxUnavailable: 1, unhealthyPodEvictionPolicy: "AlwaysAllow", selector: { matchLabels: { app: "web" } } });
  assert.equal(b.metadata.ownerReferences[0].uid, "uid-web");
});

test("a deployment that already has a budget does not get a second one", async () => {
  const own = { metadata: { namespace: "shop" }, spec: { selector: { matchLabels: { app: "web" } } } };
  const expr = { metadata: { namespace: "shop" }, spec: { selector: { matchExpressions: [{ key: "app", operator: "Exists" }] } } };
  const elsewhere = { ...own, metadata: { namespace: "other" } };
  assert.equal((await runScript([deployment("web", 2)], [own])).created.length, 0);
  assert.equal((await runScript([deployment("web", 2)], [expr])).created.length, 0);
  assert.equal((await runScript([deployment("web", 2)], [elsewhere])).created.length, 1);
});

test("a budget that cannot be created fails the job without stopping the others", async () => {
  const refused = await runScript([deployment("a", 2), deployment("b", 2)], [], 403);
  assert.equal(refused.code, 1);
  assert.equal(refused.created.length, 2);
  assert.equal((await runScript([deployment("a", 2)], [], 409)).code, 0, "another run created it first");
});

test("the job can only list deployments, and list, create and delete budgets", () => {
  const items = budgetManifests("canine") as any[];
  assert.deepEqual(items.find((i) => i.kind === "ClusterRole").rules.flatMap((r: any) => r.verbs), ["list", "list", "create", "delete"]);
  const pod = items.find((i) => i.kind === "CronJob").spec.jobTemplate.spec.template.spec;
  assert.match(pod.containers[0].image, /@sha256:[0-9a-f]{64}$/);
});

test("installing Canine sets up the budgets", async () => {
  const names: string[] = [];
  const spec = parseSpec(readFileSync(new URL("../examples/digitalocean-canine.yaml", import.meta.url), "utf8"));
  await installCanine(spec, ".", "ops@example.com", {
    sleep: async () => {},
    run: async (_args, stdin) => {
      if (stdin) names.push(...JSON.parse(stdin).items.map((i: any) => `${i.kind}/${i.metadata.name}`));
      return "";
    },
  });
  assert.ok(names.includes("CronJob/canine-budgets"));
});

test("replicas that share a disk get no budget: it would stop their node from draining", async () => {
  const shared = deployment("files", 2);
  (shared.spec.template.metadata.labels as Record<string, string>)["stardust.dev/canine-disk"] = "true";
  const { code, created } = await runScript([shared, deployment("web", 2)], []);
  assert.equal(code, 0);
  assert.deepEqual(created.map((c) => c.metadata.ownerReferences[0].name), ["web"]);
});

test("an application that gets a disk loses the budget stardust gave it, and no other", async () => {
  const shared = deployment("files", 2);
  (shared.spec.template.metadata.labels as Record<string, string>)["stardust.dev/canine-disk"] = "true";
  const budget = (name: string, namespace: string, by: string) => ({ metadata: { name, namespace, labels: { "app.kubernetes.io/managed-by": by } }, spec: { selector: { matchLabels: { app: "files" } } } });
  const ours = await runScript([shared], [budget("stardust-files", "shop", "stardust"), budget("mine", "shop", "stardust"), budget("stardust-files", "elsewhere", "stardust")]);
  assert.deepEqual(ours.deleted, ["/apis/policy/v1/namespaces/shop/poddisruptionbudgets/stardust-files"]);
  assert.deepEqual((await runScript([shared], [budget("stardust-files", "shop", "someone")])).deleted, []);
  const down = { ...shared, spec: { ...shared.spec, replicas: 1 } };
  assert.equal((await runScript([down], [budget("stardust-files", "shop", "stardust")])).deleted.length, 1, "whatever its replicas");
  const plain = deployment("files", 2);
  assert.deepEqual((await runScript([plain], [budget("stardust-files", "shop", "stardust")])).deleted, []);
});
