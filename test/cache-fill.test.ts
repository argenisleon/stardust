import assert from "node:assert/strict";
import { test } from "node:test";
import { fill, fillCache, fillManifests, nodeImages, previewFill, type FillInput } from "../src/cache/fill.js";

const input = (images: string[]): FillInput => ({
  address: "203.0.113.9", ca: "PEM", username: "stardust", password: "secret", images, arch: "amd64",
  ports: { "docker.io": 5001, "ghcr.io": 5002, "registry.k8s.io": 5003, "quay.io": 5004 },
});

/** A registry with one image that is a list of two architectures, and one plain image. What it was asked is recorded. */
function registry() {
  const asked: string[] = [];
  const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
  const answers: Record<string, () => Response> = {
    "5001/v2/library/mysql/manifests/sha256:index": () => json({ manifests: [{ digest: "sha256:arm", platform: { os: "linux", architecture: "arm64" } }, { digest: "sha256:amd", platform: { os: "linux", architecture: "amd64" } }] }),
    "5001/v2/library/mysql/manifests/sha256:amd": () => json({ config: { digest: "sha256:cfg" }, layers: [{ digest: "sha256:l1" }, { digest: "sha256:l2" }] }),
    "5002/v2/acme/tool/manifests/v1": () => json({ config: { digest: "sha256:c" }, layers: [{ digest: "sha256:l" }] }),
  };
  const request = (async (url: string, init: RequestInit) => {
    const key = url.replace("https://203.0.113.9:", "");
    asked.push(key);
    assert.equal((init.headers as Record<string, string>).authorization, `Basic ${btoa("stardust:secret")}`);
    if (key.includes("/blobs/")) return new Response("layer bytes", { status: 200 });
    return answers[key]?.() ?? new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return { request, asked };
}

test("filling asks the registry for the manifest of the nodes' architecture and every layer of each image", async () => {
  const r = registry();
  const result = await fill(input(["docker.io/library/mysql:8.4@sha256:index", "ghcr.io/acme/tool:v1", "ghcr.io/acme/private:v2", "gcr.io/other/thing:v1"]), r.request);
  assert.deepEqual(result.kept, ["docker.io/library/mysql:8.4@sha256:index", "ghcr.io/acme/tool:v1"]);
  assert.deepEqual(result.missing, [{ image: "ghcr.io/acme/private:v2", why: "HTTP 404" }, { image: "gcr.io/other/thing:v1", why: "its registry is not mirrored" }]);
  assert.deepEqual(r.asked.filter((a) => a.startsWith("5001")), [
    "5001/v2/library/mysql/manifests/sha256:index", "5001/v2/library/mysql/manifests/sha256:amd",
    "5001/v2/library/mysql/blobs/sha256:cfg", "5001/v2/library/mysql/blobs/sha256:l1", "5001/v2/library/mysql/blobs/sha256:l2",
  ]);
  assert.ok(!r.asked.some((a) => a.includes("sha256:arm")), "not the other architecture");
});

const nodes = JSON.stringify({ items: [
  { status: { nodeInfo: { architecture: "amd64" }, images: [{ names: ["ghcr.io/acme/tool@sha256:aaa", "ghcr.io/acme/tool:v1"] }, { names: ["docker.io/library/mysql:8.4"] }] } },
  { status: { nodeInfo: { architecture: "amd64" }, images: [{ names: ["ghcr.io/acme/tool:v1", "ghcr.io/acme/tool@sha256:aaa"] }, { names: ["gcr.io/other/thing:v1"] }] } },
] });

test("the images of a cluster are those its nodes hold, once each, by digest when the node knows it", async () => {
  assert.deepEqual(nodeImages(nodes), { images: ["docker.io/library/mysql:8.4", "gcr.io/other/thing:v1", "ghcr.io/acme/tool@sha256:aaa"], arch: "amd64" });
  const preview = await previewFill(async () => nodes);
  assert.deepEqual([preview.images.length, preview.others], [2, ["gcr.io/other/thing:v1"]]);
});

test("the job carries the function as text that runs alone, and the password only in its secret", () => {
  const [secret, job] = fillManifests(input(["ghcr.io/acme/tool:v1"])) as any[];
  assert.equal(JSON.parse(secret.stringData.FILL).password, "secret");
  const container = job.spec.template.spec.containers[0];
  assert.doesNotMatch(JSON.stringify(job), /secret"|PEM/, "nothing of the registry in the job itself");
  assert.deepEqual(container.command.slice(0, 2), ["bun", "-e"]);
  assert.doesNotThrow(() => new Function(container.command[2]), "the text parses as JavaScript");
  assert.match(container.command[2], /STARDUST_FILL /);
});

test("filling runs the job, reads what it kept and deletes the secret, also when the job fails", async () => {
  const cluster = (logs: string, wait: () => string = () => "") => {
    const calls: string[] = [];
    const run = async (args: string[]) => {
      calls.push(args.slice(0, 3).join(" "));
      if (args[0] === "get") return nodes;
      if (args[0] === "wait") return wait();
      if (args[0] === "logs") return logs;
      return "";
    };
    return { run, calls };
  };
  const m = { address: "203.0.113.9", ca: "PEM", username: "stardust", password: "secret" };
  const ok = cluster(`noise\nSTARDUST_FILL ${JSON.stringify({ kept: ["docker.io/library/mysql:8.4"], missing: [{ image: "ghcr.io/acme/tool@sha256:aaa", why: "HTTP 404" }] })}\n`);
  const lines = await fillCache(m, ok.run);
  assert.match(lines[0]!, /keeps 1 of the 2 images/);
  assert.match(lines[1]!, /ghcr\.io\/acme\/tool \(HTTP 404\).*private image is never kept/);
  assert.match(lines[2]!, /does not mirror: gcr\.io\/other\/thing:v1/);
  assert.equal(ok.calls.at(-2), "delete secret stardust-cache-fill");
  const failed = cluster("boom", () => { throw new Error("timed out waiting for the condition"); });
  await assert.rejects(fillCache(m, failed.run), /did not end: timed out.*\n?boom/s);
  assert.ok(failed.calls.includes("delete secret stardust-cache-fill"));
});
