import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { tempDir } from "./tmp.js";
import path from "node:path";
import { test } from "node:test";
import { parseSpec } from "../src/spec.js";
import { guardVolumes, installStorage, markStorage, STORAGE, storageManifests, storageToken, volumeApi, volumeTag, type Volume } from "../src/storage.js";

const example = (name: string) => parseSpec(readFileSync(new URL(`../examples/${name}.yaml`, import.meta.url), "utf8"));
const spec = example("digitalocean-apps");
const env = { DIGITALOCEAN_TOKEN: "main", STARDUST_CSI_TOKEN: "volumes-only" };
const temp = () => tempDir("stardust-");
const disk: Volume = { id: "1", name: "pvc-1", size_gigabytes: 10, tags: [volumeTag(spec.name)] };
const noSleep = async () => {};

function fakeApi(volumes: Volume[], failures = 0) {
  const state = { volumes: [...volumes], removed: [] as string[], failures, forgotten: 0 };
  return {
    state,
    api: () => ({
      forget: async () => { state.forgotten++; },
      list: async () => state.volumes,
      remove: async (id: string) => {
        if (state.failures-- > 0) throw new Error("409");
        state.removed.push(id);
        state.volumes = state.volumes.filter((v) => v.id !== id);
      },
    }),
  };
}
const answers = (out: string) => async () => out;
const unreachable = async (): Promise<string> => { throw new Error("timeout"); };

test("volumes need their own limited token and nodes that can share disks", () => {
  assert.equal(storageToken(spec, env), "volumes-only");
  assert.throws(() => storageToken(spec, { DIGITALOCEAN_TOKEN: "main" }), /STARDUST_CSI_TOKEN is not set/);
  assert.throws(() => storageToken(spec, { DIGITALOCEAN_TOKEN: "x", STARDUST_CSI_TOKEN: "x" }), /same as/);
  assert.throws(() => storageToken(example("hetzner-small"), env), /DigitalOcean/);
});

test("the token only reaches the controller, and disks are tagged and kept by default", () => {
  const items = storageManifests(spec, "volumes-only") as any[];
  const find = (kind: string) => items.find((i) => i.kind === kind);
  assert.doesNotMatch(JSON.stringify(items.filter((i) => i.kind !== "Secret")), /volumes-only/);
  assert.doesNotMatch(JSON.stringify(find("DaemonSet")), /token=|secretKeyRef|udev/);
  const plugin = find("StatefulSet").spec.template.spec.containers.at(-1);
  assert.ok(plugin.args.includes(`--do-tag=${volumeTag("apps-do")}`));
  const classes = items.filter((i) => i.kind === "StorageClass");
  const byDefault = classes.filter((c) => c.metadata.annotations["storageclass.kubernetes.io/is-default-class"] === "true");
  assert.deepEqual(byDefault.map((c) => c.reclaimPolicy), ["Retain"]);
  for (const w of [find("StatefulSet"), find("DaemonSet")]) {
    for (const c of w.spec.template.spec.containers) assert.match(c.image, /@sha256:[0-9a-f]{64}$/);
  }
});

test("the node plugin stays on a node being removed, to unmount its disks", () => {
  const { template } = (storageManifests(spec, "t") as any[]).find((i) => i.kind === "DaemonSet").spec;
  assert.deepEqual(template.spec.tolerations, [{ operator: "Exists" }]);
  assert.equal(template.metadata.annotations["cluster-autoscaler.kubernetes.io/enable-ds-eviction"], "false");
});

test("installing leaves a mark before touching the cluster", async () => {
  const dir = temp();
  await assert.rejects(installStorage(spec, dir, unreachable, env));
  assert.ok(existsSync(path.join(dir, "storage.json")), "a half-finished install may have created disks");
});

test("destroy stops when there are disks and nobody said what to do", async () => {
  const dir = temp();
  await markStorage(dir, spec.name);
  await assert.rejects(guardVolumes(dir, spec, undefined, unreachable, { api: fakeApi([disk]).api }), /pvc-1 \(10 GiB\)[\s\S]*1\.00 USD[\s\S]*Nothing was destroyed/);
});

test("destroy stops when it cannot tell, unless told to keep", async () => {
  const dir = temp();
  const forbidden = () => ({ list: async (): Promise<Volume[]> => { throw new Error("HTTP 403"); }, remove: async () => {} });
  await markStorage(dir, spec.name);
  await assert.rejects(guardVolumes(dir, spec, undefined, unreachable, { api: forbidden }), /403.*Nothing was destroyed/);
  await assert.rejects(guardVolumes(dir, spec, "delete", unreachable, { api: forbidden }), /403/);
  assert.match(await (await guardVolumes(dir, spec, "keep", unreachable, { api: forbidden }))(), /could not be listed/);
  // Not marked here and the cluster does not answer: it may have been installed elsewhere.
  await assert.rejects(guardVolumes(temp(), spec, undefined, unreachable, { api: forbidden }), /403/);
});

test("clusters without volumes are destroyed as before, without asking DigitalOcean", async () => {
  const never = () => { throw new Error("must not be asked"); };
  assert.equal(await (await guardVolumes(temp(), spec, undefined, answers(""), { api: never }))(), "");
  assert.equal(await (await guardVolumes(temp(), example("hetzner-small"), undefined, unreachable, { api: never }))(), "");
});

test("the driver is looked for with a raw request, and NotFound means none", async () => {
  const asked: string[][] = [];
  const notFound = async (args: string[]) => { asked.push(args); throw new Error('Error from server (NotFound): the server could not find the requested resource'); };
  const never = () => { throw new Error("must not be asked"); };
  assert.equal(await (await guardVolumes(temp(), spec, undefined, notFound, { api: never }))(), "");
  assert.deepEqual(asked[0]!.slice(0, 2), ["get", "--raw"], "no discovery, which the timeout does not cover");
});

test("volumes installed from another computer are noticed", async () => {
  await assert.rejects(guardVolumes(temp(), spec, undefined, answers(`csidriver/${STORAGE.driver}`), { api: fakeApi([disk]).api }), /pvc-1/);
});

test("keeping disks says so; deleting them retries while they leave the machine", async () => {
  const dir = temp();
  await markStorage(dir, spec.name);
  const kept = fakeApi([disk]);
  assert.match(await (await guardVolumes(dir, spec, "keep", unreachable, { api: kept.api }))(), /Kept 1 disk/);
  assert.deepEqual(kept.state.removed, []);
  assert.equal(kept.state.forgotten, 0, "the tag stays with the disks it marks");

  const busy = fakeApi([disk], 2);
  const finish = await guardVolumes(dir, undefined, "delete", unreachable, { api: busy.api, sleep: noSleep });
  assert.deepEqual(busy.state.removed, [], "nothing is deleted before the machines are");
  busy.state.volumes.push({ ...disk, id: "2" });
  assert.match(await finish(), /Deleted 2/, "also the ones created meanwhile");
  assert.equal(busy.state.forgotten, 1, "and then their tag, so nothing is left in DigitalOcean");
  assert.ok(!existsSync(path.join(dir, "storage.json")));

  await markStorage(dir, spec.name);
  const stuck = fakeApi([disk], 99);
  await assert.rejects((await guardVolumes(dir, spec, "delete", unreachable, { api: stuck.api, sleep: noSleep }))(), /could not be deleted/);
  assert.ok(existsSync(path.join(dir, "storage.json")), "so that destroy can be run again");
});

test("a check that fails once the machines are gone says so, and destroy can be repeated", async () => {
  const dir = temp();
  let calls = 0;
  const api = () => ({ list: async () => { if (calls++) throw new Error("HTTP 500"); return [disk]; }, remove: async () => {} });
  const finish = await guardVolumes(dir, spec, "delete", unreachable, { api });
  await assert.rejects(finish(), /machines were destroyed.*500/);
  assert.equal(JSON.parse(readFileSync(path.join(dir, "storage.json"), "utf8")).cluster, spec.name);
});

test("only the disks of this cluster are listed, on every page", async () => {
  const pages = [
    { volumes: [disk, { ...disk, id: "x", tags: [volumeTag("apps-do-2")] }], links: { pages: { next: "more" } } },
    { volumes: [{ ...disk, id: "2" }, { ...disk, id: "y", tags: null }], links: {} },
  ];
  const urls: string[] = [];
  const request = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(pages[urls.length - 1]));
  }) as unknown as typeof fetch;
  assert.deepEqual((await volumeApi(spec.name, env, request).list()).map((v) => v.id), ["1", "2"]);
  const broken = (async () => new Response("{}")) as unknown as typeof fetch;
  await assert.rejects(volumeApi(spec.name, env, broken).list(), /unexpected/);
  const gone = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  await volumeApi(spec.name, env, gone).remove("1");
});

test("the tag of the disks is deleted with the deploy token, and a failure does not stop destroy", async () => {
  const calls: { url: string; method?: string; auth?: string }[] = [];
  const request = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method, auth: (init.headers as Record<string, string>).authorization });
    return new Response("", { status: 403 });
  }) as unknown as typeof fetch;
  await volumeApi(spec.name, env, request).forget?.();
  assert.deepEqual(calls, [{ url: `https://api.digitalocean.com/v2/tags/${volumeTag(spec.name)}`, method: "DELETE", auth: "Bearer main" }]);
  const offline = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  await volumeApi(spec.name, env, offline).forget?.();
});
