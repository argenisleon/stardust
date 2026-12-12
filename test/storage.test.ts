import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { tempDir } from "./tmp.js";
import path from "node:path";
import { test } from "node:test";
import { parseSpec } from "../src/spec.js";
import { guardVolumes, installStorage, markStorage, STORAGE, storageAdvice, storageManifests, storageProvider, storageToken, volumeApi, volumeTag, vultrVolumePrefix, type Volume } from "../src/storage.js";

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
  assert.throws(() => storageToken(example("hetzner-small"), env), /DigitalOcean, Vultr, Google Cloud and AWS/);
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

// ---- Vultr ---------------------------------------------------------------------

const vultr = (region = "ewr", platform = "{ storage: true }") => parseSpec(`
name: shop
provider: vultr
region: ${region}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2 }]
platform: ${platform}`);
// SAFETY: the manifests are plain objects built in storage.ts; the tests read a few of their fields.
const find = (items: unknown[], kind: string, name: string) => (items as any[]).find((o) => o.kind === kind && o.metadata.name === name);

test("Vultr: its own driver, the key only in the controller, and disks named after the cluster", () => {
  const items = storageManifests(vultr(), "volumes-only");
  assert.ok(find(items, "CSIDriver", "block.csi.vultr.com"));
  assert.deepEqual(find(items, "StorageClass", "stardust").parameters, { storage_type: "block", disk_type: "nvme" });
  assert.equal(find(items, "StorageClass", "stardust").reclaimPolicy, "Retain");
  const controller = find(items, "StatefulSet", "csi-vultr-controller").spec.template.spec;
  assert.equal(controller.hostNetwork, true, "the plugin asks the metadata service where it runs");
  const provisioner = controller.containers.find((c: any) => c.name === "csi-provisioner");
  assert.ok(provisioner.args.includes("--volume-name-prefix=stardust-shop-pvc"));
  const plugin = controller.containers.find((c: any) => c.name === "csi-vultr-plugin");
  assert.match(plugin.image, /^docker\.io\/vultr\/vultr-csi:v[0-9.]+@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(plugin.env, [{ name: "VULTR_API_KEY", valueFrom: { secretKeyRef: { name: "csi-vultr-token", key: "access-token" } } }]);
  const node = find(items, "DaemonSet", "csi-vultr-node").spec.template.spec;
  assert.equal(JSON.stringify(node).includes("VULTR_API_KEY"), false, "the nodes only mount");
  const guard = find(items, "Deployment", "stardust-node-guard").spec.template.spec.containers[0];
  assert.deepEqual(guard.env.slice(0, 2), [{ name: "STARDUST_GUARD_PROVIDER", value: "vultr" }, { name: "VULTR_API_KEY", valueFrom: { secretKeyRef: { name: "csi-vultr-token", key: "access-token" } } }], "the guard asks Vultr, with the key of the disks");
  assert.equal(JSON.stringify(items).includes("digitalocean"), false);
});

test("Vultr: a region without NVMe disks gets HDD ones, of 40 GiB or more", () => {
  assert.equal(find(storageManifests(vultr("mia"), "k"), "StorageClass", "stardust").parameters.disk_type, "hdd");
  assert.throws(() => vultr("mia", "{ storage: true, redis: [{ name: cache }] }"), /smallest disk of vultr in mia is 40 GiB; give 'cache' size: 40 or more/);
  assert.equal(vultr("mia", "{ storage: true, redis: [{ name: cache, size: 40 }] }").platform!.redis[0]!.size, 40);
  assert.equal(vultr("ewr", "{ storage: true, redis: [{ name: cache }] }").platform!.redis[0]!.size, 1);
  assert.throws(() => storageToken(vultr(), { VULTR_API_KEY: "k", STARDUST_CSI_TOKEN: "k" }), /same as VULTR_API_KEY/);
});

test("Vultr: only the disks the driver of this cluster named are listed, on every page, and deleted", async () => {
  const asked: string[] = [];
  const mine = `${vultrVolumePrefix("shop")}-0123456789abcdef`;
  const pages: Record<string, unknown> = {
    "": { blocks: [{ id: "a", label: mine, size_gb: 10 }, { id: "b", label: "stardust-shop-pvc-pvc-0123456789abcdef", size_gb: 5 }], meta: { links: { next: "cur2" } } },
    cur2: { blocks: [{ id: "c", label: "something-else", size_gb: 40 }, { id: "d", label: "", size_gb: 1 }], meta: { links: { next: "" } } },
  };
  const request = (async (url: string, init?: RequestInit) => {
    asked.push(`${init?.method} ${url.replace("https://api.vultr.com/v2/blocks", "")}`);
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    return new Response(JSON.stringify(pages[new URL(url).searchParams.get("cursor") ?? ""]), { status: 200 });
  }) as typeof fetch;
  const api = volumeApi("shop", { STARDUST_CSI_TOKEN: "k" }, request, "vultr");
  assert.deepEqual(await api.list(), [{ id: "a", name: mine, size_gigabytes: 10 }], "not the disks of cluster 'shop-pvc', nor anyone else's");
  await api.remove("a");
  assert.deepEqual(asked, ["GET ?per_page=500", "GET ?per_page=500&cursor=cur2", "DELETE /a"]);
});

test("Vultr: destroy asks the API of the provider the volumes were installed on", async () => {
  const dir = temp();
  await markStorage(dir, "shop", "vultr");
  assert.equal(await storageProvider(dir), "vultr");
  const old = temp();
  await markStorage(old, "shop");
  assert.equal(await storageProvider(old, vultr()), "digitalocean", "what was written wins over the spec");
  assert.equal(await storageProvider(temp(), vultr()), "vultr");
  const { api } = fakeApi([{ id: "1", name: "x", size_gigabytes: 10 }]);
  await assert.rejects(guardVolumes(dir, vultr(), undefined, unreachable, { api, sleep: noSleep }), /has 1 disk/);
});

test("Vultr: installing says which addresses of the nodes the key of the driver must be allowed from", async () => {
  const asked: string[][] = [];
  const run = async (args: string[]) => {
    asked.push(args);
    return args[0] === "get" ? "45.77.150.254 68.232.175.37" : "";
  };
  const said = await installStorage(vultr(), temp(), run, { VULTR_API_KEY: "deploy", STARDUST_CSI_TOKEN: "volumes" });
  assert.match(said, /^Volumes are ready\./);
  assert.match(said, /Access Control of the Vultr user of STARDUST_CSI_TOKEN, allow 45\.77\.150\.254\/32, 68\.232\.175\.37\/32/);
  assert.ok(asked.some((a) => a.includes("statefulset/csi-vultr-controller")));
  assert.ok(asked.some((a) => a[0] === "get" && a.includes("node-role.kubernetes.io/control-plane")), "only the control plane, where the controller runs");
  assert.match(await storageAdvice(vultr(), unreachable, {}), /allow the address of every control plane node/, "a cluster that does not answer still gets the advice");
  assert.equal(await storageAdvice(spec, unreachable), "", "DigitalOcean tokens are not tied to addresses");
});

test("the Vultr disk controller runs on the control plane, whose addresses do not change with the autoscaler", () => {
  const controller = (s: Parameters<typeof storageManifests>[0]) => (storageManifests(s, "t") as any[]).find((i) => i.kind === "StatefulSet").spec.template.spec;
  const v = controller(vultr());
  assert.deepEqual(v.nodeSelector, { "node-role.kubernetes.io/control-plane": "" });
  assert.ok(v.tolerations.some((t: { key?: string }) => t.key === "node-role.kubernetes.io/control-plane"));
  assert.deepEqual(controller(spec).nodeSelector, { "node-role.kubernetes.io/control-plane": "" }, "on DigitalOcean too: a worker that goes down would take it with it");
});

const gcp = (platform = "{ storage: true }") => parseSpec(`
name: shop
provider: gcp
region: us-central1
adminCidrs: ["203.0.113.7/32"]
controlPlane: { size: small, count: 1 }
pools: [{ name: web, size: small, count: 2 }]
platform: ${platform}
`);

test("on Google Cloud the key reaches the controller as a file, and disks are labelled with the cluster", () => {
  const items = storageManifests(gcp(), "{\"type\":\"service_account\"}") as any[];
  assert.ok(find(items, "CSIDriver", "pd.csi.storage.gke.io"));
  assert.equal(find(items, "StorageClass", "stardust").parameters.type, "pd-balanced");
  const controller = find(items, "StatefulSet", "csi-gcp-controller").spec.template.spec;
  assert.equal(controller.hostNetwork, true, "it asks the metadata server for the project and zone");
  assert.deepEqual(controller.nodeSelector, { "node-role.kubernetes.io/control-plane": "" }, "a worker that goes down would take it, and every disk move, with it");
  const plugin = controller.containers.find((c: any) => c.name === "csi-gcp-plugin");
  assert.match(plugin.image, /^registry\.k8s\.io\/cloud-provider-gcp\/gcp-compute-persistent-disk-csi-driver:v[0-9.]+@sha256:[0-9a-f]{64}$/);
  assert.ok(plugin.args.includes("--extra-labels=stardust-volumes=shop"));
  assert.deepEqual(plugin.env, [{ name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/etc/stardust-csi/key.json" }]);
  assert.ok(plugin.volumeMounts.some((m: any) => m.mountPath === "/etc/stardust-csi" && m.readOnly));
  assert.deepEqual(controller.volumes.find((v: any) => v.name === "token").secret, { secretName: "csi-gcp-token", items: [{ key: "access-token", path: "key.json" }] });
  const node = find(items, "DaemonSet", "csi-gcp-node").spec.template.spec;
  assert.doesNotMatch(JSON.stringify(node), /csi-gcp-token/, "the node plugin only mounts");
  assert.ok(node.volumes.some((v: any) => v.hostPath?.path === "/run/udev"));
  assert.throws(() => storageToken(gcp(), { GOOGLE_CREDENTIALS: "k", STARDUST_CSI_TOKEN: "k" }), /same as GOOGLE_CREDENTIALS/);
  assert.throws(() => storageToken(gcp(), {}), /service account key/);
  assert.throws(() => gcp("{ storage: true, redis: [{ name: cache }] }"), /10 GiB/);
});

test("on Google Cloud destroy finds the disks of the cluster by their label, in every zone", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const key = JSON.stringify({ type: "service_account", client_email: "csi@p.iam.gserviceaccount.com", private_key: privateKey, project_id: "p" });
  const asked: string[] = [];
  const request = (async (url: string, init?: RequestInit) => {
    if (url.startsWith("https://oauth2")) return new Response(JSON.stringify({ access_token: "t" }));
    asked.push(`${init?.method} ${url.replace("https://compute.googleapis.com/compute/v1/projects/p", "")}`);
    if (init?.method === "DELETE") return new Response("{}");
    return new Response(JSON.stringify({ items: { "zones/us-central1-a": { disks: [{ name: "pvc-1", sizeGb: "10", zone: "https://x/zones/us-central1-a" }] }, "zones/us-east1-b": {} } }));
  }) as typeof fetch;
  const api = volumeApi("shop", { STARDUST_CSI_TOKEN: key }, request, "gcp");
  assert.deepEqual(await api.list(), [{ id: "us-central1-a/pvc-1", name: "pvc-1", size_gigabytes: 10 }]);
  await api.remove("us-central1-a/pvc-1");
  assert.deepEqual(asked, [`GET /aggregated/disks?filter=${encodeURIComponent("labels.stardust-volumes=shop")}`, "DELETE /zones/us-central1-a/disks/pvc-1"]);
});
