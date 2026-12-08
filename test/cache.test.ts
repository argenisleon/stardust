import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cacheCost, cacheOf, clustersWithCache, compileCache, removalWarnings } from "../src/cache/index.js";
import { cacheImageName, isCacheText, parseCache } from "../src/cache/spec.js";
import { CATALOG } from "../src/catalog.js";
import { compile } from "../src/compile.js";
import { keyOf, parseHolder, requirementsOf } from "../src/credentials.js";
import { cacheRequirements, requirements } from "../src/requirements.js";
import { parseSpec, stringifySpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

const V = CATALOG.talosVersion;
const cacheText = (rest = "") => `cache:\n  name: cache\n  provider: digitalocean\n  regions: [nyc3, sfo3]\n${rest}`;
const cluster = (rest = "", provider = "digitalocean", region = "nyc3") => parseSpec(`
name: shop
provider: ${provider}
region: ${region}
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 2, autoscale: { min: 2, max: 4 } }]
${rest}`);

// SAFETY: the compiled configuration is plain JSON; the tests read the parts they name.
const parts = (o: unknown) => o as { resource: Record<string, Record<string, any>>; data?: Record<string, Record<string, any>> };

test("a cache spec keeps the default Talos version in its regions, and refuses what could not work", () => {
  const c = parseCache(cacheText());
  assert.deepEqual(c, { name: "cache", provider: "digitalocean", regions: ["nyc3", "sfo3"], talosVersions: [V], kind: "cache" });
  assert.deepEqual(parseCache(cacheText("  talosVersions: [v1.10.0, v1.11.0]\n")).talosVersions, ["v1.10.0", "v1.11.0"]);
  assert.throws(() => parseCache(cacheText().replace("digitalocean", "hetzner")), /Invalid cache spec/);
  assert.throws(() => parseCache(cacheText().replace("[nyc3, sfo3]", "[nyc3, nyc3]")), /'nyc3' is listed twice/);
  assert.throws(() => parseCache(cacheText("  talosVersions: [v1]\n")), /Talos version such as/);
  assert.throws(() => parseCache(cacheText("  mirror: {}\n")), /Invalid cache spec/);
  assert.throws(() => parseCache("cache: [\n"), /not valid YAML/);
  assert.ok(isCacheText(cacheText()) && !isCacheText("name: cache\nprovider: digitalocean\n"));
});

test("the cache is one image per Talos version, named for the account and not for a cluster", () => {
  const c = parseCache(cacheText("  talosVersions: [v1.10.0, v1.11.0]\n"));
  const { resource, data } = parts(compileCache(c));
  const images = Object.values(resource.digitalocean_custom_image!);
  assert.deepEqual(images.map((i) => i.name), ["stardust-talos-v1.10.0", "stardust-talos-v1.11.0"]);
  assert.ok(images.every((i) => i.regions.join() === "nyc3,sfo3"));
  assert.deepEqual(Object.values(data!.talos_image_factory_urls!).map((u) => [u.talos_version, u.platform]), [["v1.10.0", "digital-ocean"], ["v1.11.0", "digital-ocean"]]);
  assert.equal(cacheCost(c).monthly, 2 * 0.25 * 0.06);
});

test("a cluster that names a cache boots from its image and uploads none", () => {
  const withCache = parts(compile(cluster("cache: cache.yaml")));
  assert.equal(withCache.resource.digitalocean_custom_image, undefined);
  assert.equal(withCache.resource.talos_image_factory_schematic, undefined, "nothing is asked of the image factory");
  assert.deepEqual(withCache.data!.digitalocean_image!.talos, { name: cacheImageName(V), source: "user" });
  const droplets = Object.values(withCache.resource.digitalocean_droplet!);
  assert.ok(droplets.length === 3 && droplets.every((d) => d.image === "${data.digitalocean_image.talos.id}"));
  assert.ok(withCache.data!.digitalocean_firewall!.before!.depends_on.includes("data.digitalocean_image.talos"));

  const without = parts(compile(cluster()));
  assert.equal(without.resource.digitalocean_custom_image!.talos!.name, `shop-talos-${V}`);
  assert.equal(without.data?.digitalocean_image, undefined);
  assert.ok(Object.values(without.resource.digitalocean_droplet!).every((d) => d.image === "${digitalocean_custom_image.talos.id}"));
});

test("a cache is only for DigitalOcean clusters, and stays in the spec that is written back", () => {
  assert.throws(() => cluster("cache: cache.yaml", "hetzner", "nbg1"), /only available on DigitalOcean/);
  assert.throws(() => cluster("cache: /etc/cache.yaml"), /folder of this spec/);
  assert.equal(parseSpec(stringifySpec(cluster("cache: cache.yaml"))).cache, "cache.yaml");
});

test("with a cache, the tokens of the cluster only read the image; the cache's token keeps it", () => {
  const scopes = (rest: string, name: string) => requirements(cluster(rest)).find((r) => r.name === name)!.permissions;
  assert.ok(scopes("", "DIGITALOCEAN_TOKEN").includes("image: create, read, delete"));
  assert.ok(scopes("cache: cache.yaml", "DIGITALOCEAN_TOKEN").includes("image: read"));
  assert.ok(!scopes("cache: cache.yaml", "DIGITALOCEAN_TOKEN").some((p) => p.startsWith("image: create")));
  assert.ok(scopes("cache: cache.yaml", "STARDUST_AUTOSCALER_TOKEN").includes("image: read"));

  const c = parseCache(cacheText());
  const [token] = cacheRequirements(c);
  assert.equal(token!.name, "DIGITALOCEAN_TOKEN");
  const doc = readFileSync("docs/tokens.md", "utf8");
  for (const p of token!.permissions) assert.ok(doc.includes(`\`${p}\``), `${p} is not in docs/tokens.md`);
});

test("the credentials of a cache are kept apart from a cluster of the same name", () => {
  const c = parseHolder(cacheText());
  assert.equal(keyOf(c), "cache-cache");
  assert.deepEqual(requirementsOf(c).map((r) => r.name), ["DIGITALOCEAN_TOKEN"]);
  assert.equal(keyOf(parseHolder("witness:\n  name: cache\n  provider: hetzner\n  region: fsn1\n")), "witness-cache");
  assert.equal(keyOf(parseHolder(stringifySpec(cluster()))), "shop");
});

test("plan checks that the cache a cluster names keeps its image where its machines are", async () => {
  const dir = tempDir("stardust-cache-");
  writeFileSync(path.join(dir, "cache.yaml"), cacheText());
  assert.equal((await cacheOf(cluster("cache: cache.yaml"), dir))!.name, "cache");
  assert.equal(await cacheOf(cluster(), dir), undefined, "a cluster without the line uploads its own");
  await assert.rejects(cacheOf(cluster("cache: otra.yaml"), dir), /otra\.yaml was not found/);
  await assert.rejects(cacheOf(cluster("cache: cache.yaml", "digitalocean", "ams3"), dir), /does not keep the image in ams3.*keeps it in nyc3, sfo3.*cache_plan and cache_apply/);
  await assert.rejects(cacheOf(cluster("cache: cache.yaml\ntalosVersion: v1.9.0"), dir), /does not keep Talos v1\.9\.0/);
});

test("removing a cache names the clusters deployed from here that take their image from it", async () => {
  const stardust = path.join(tempDir("stardust-cache-"), ".stardust");
  for (const [name, rest] of [["shop", "cache: cache.yaml"], ["blog", ""]] as const) {
    mkdirSync(path.join(stardust, name), { recursive: true });
    writeFileSync(path.join(stardust, name, "applied.yaml"), stringifySpec(cluster(rest)));
  }
  mkdirSync(path.join(stardust, "cache-cache"), { recursive: true });
  assert.deepEqual(await clustersWithCache(stardust), ["shop"]);
  const c = parseCache(cacheText());
  assert.match((await removalWarnings(c, stardust)).join("\n"), /WARNING: shop \(deployed from here\).*cannot create a machine/);
  assert.match((await removalWarnings(c, path.join(stardust, "none"))).join("\n"), /No cluster deployed from here names a cache/);
});

test("the agent of the autoscaler gets the mirrors of the cluster, so it does not take them off the nodes", async () => {
  const { mirrorEnv } = await import("../src/cache/spec.js");
  const dir = tempDir("stardust-cache-");
  assert.deepEqual(await mirrorEnv(dir), {}, "a cluster without mirrors");
  writeFileSync(path.join(dir, "cache.auto.tfvars.json"), JSON.stringify({ registry_mirrors: '{"machine":{}}' }));
  assert.deepEqual(await mirrorEnv(dir), { TF_VAR_registry_mirrors: '{"machine":{}}' });
  // The spec the agent reads keeps the cache line: it boots new nodes from the image of the cache.
  const { autoscalerManifests } = await import("../src/autoscaler.js");
  const manifests = autoscalerManifests(cluster("cache: cache.yaml"), { STARDUST_AUTOSCALER_TOKEN: "t", ...(await mirrorEnv(dir)) }) as any[];
  assert.match(manifests.find((m) => m.kind === "ConfigMap").data["spec.yaml"], /cache: cache\.yaml/);
  assert.equal(manifests.find((m) => m.kind === "Secret").stringData.TF_VAR_registry_mirrors, '{"machine":{}}');
});

test("a cache with a registry is a machine with one mirror per registry, a fixed address and a volume", async () => {
  const { MIRRORS, registryConfig } = await import("../src/cache/registry.js");
  const c = parseCache(cacheText("  registry: {}\n"));
  assert.deepEqual(c.registry, { disk: 20 });
  assert.throws(() => parseCache(cacheText("  registry: { disk: 5 }\n")), /Invalid cache spec/);
  const compiled = compileCache(c);
  const { resource } = parts(compiled);
  assert.deepEqual([resource.digitalocean_volume!.registry!.size, resource.digitalocean_volume!.registry!.region], [20, "nyc3"]);
  assert.deepEqual(resource.digitalocean_droplet!.registry!.volume_ids, ["${digitalocean_volume.registry.id}"]);
  assert.equal(resource.digitalocean_firewall!.registry!.inbound_rule[0].port_range, "5001-5004");
  assert.deepEqual(resource.tls_self_signed_cert!.registry!.ip_addresses, ["${digitalocean_reserved_ip.registry.ip_address}"]);
  // SAFETY: compileCache declares this output when the cache has a registry.
  assert.equal((compiled as { output: { registry: { sensitive: boolean } } }).output.registry.sensitive, true);

  const userData: string = resource.digitalocean_droplet!.registry!.user_data;
  const files = [...userData.matchAll(/- path: (\S+)\n.*\n.*\n  content: (\S+)/g)].map((m) => [m[1]!, m[2]!] as const);
  const text = (p: string) => Buffer.from(files.find(([f]) => f === p)![1], "base64").toString();
  assert.deepEqual(MIRRORS.map((m) => m.host), ["docker.io", "ghcr.io", "registry.k8s.io", "quay.io"]);
  assert.match(text("/etc/stardust-cache/docker-io.yml"), /remoteurl: https:\/\/registry-1\.docker\.io\n  ttl: 0/);
  assert.match(text("/etc/stardust-cache/ghcr-io.yml"), /addr: ":5002"[\s\S]*htpasswd/);
  assert.match(text("/opt/stardust-cache/setup.sh"), /sha256sum -c -[\s\S]*enable --now stardust-cache-guard\.timer/);
  // A full volume must not break pulls: the mirrors stop, and start again when there is room.
  assert.match(text("/opt/stardust-cache/guard.sh"), /-ge 90 \]; then systemctl stop "stardust-registry@\$mirror"; else systemctl start/);
  assert.match(text("/opt/stardust-cache/guard.sh"), /for mirror in docker-io ghcr-io registry-k8s-io quay-io; do/);
  assert.match(text("/opt/stardust-cache/guard.sh"), /resize2fs/);
  assert.match(text("/etc/systemd/system/stardust-cache-guard.timer"), /OnUnitActiveSec=60s/);
  assert.match(text("/opt/stardust-cache/setup.sh"), /scsi-0DO_Volume_stardust-cache-cache/);
  assert.ok(files.find(([f]) => f.endsWith("htpasswd"))![1].includes("random_password.registry.bcrypt_hash"), "the password is not in the generated file");
  assert.doesNotMatch(registryConfig(MIRRORS[0]!), /username|password/, "it mirrors without credentials: private images are not kept");

  assert.equal(cacheCost(c).monthly, 0.25 * 0.06 + 6 + 2);
  assert.equal(parts(compileCache(parseCache(cacheText()))).resource.digitalocean_droplet, undefined, "no machine without registry");
  const scopes = cacheRequirements(c)[0]!.permissions;
  assert.ok(scopes.includes("reserved_ip: create, read, update, delete") && scopes.some((p) => p.startsWith("block_storage:")));
  const doc = readFileSync("docs/tokens.md", "utf8");
  for (const p of scopes) assert.ok(doc.includes(`\`${p}\``), `${p} is not in docs/tokens.md`);
});

test("the nodes of a cluster with a cache take the mirrors as one more patch, when its registry gives one", async () => {
  const { mirrorPatch } = await import("../src/cache/registry.js");
  // SAFETY: the patch is plain JSON; the test reads the parts it names.
  const patch = mirrorPatch({ address: "203.0.113.9", ca: "PEM", username: "stardust", password: "secret" }) as { machine: { registries: { mirrors: Record<string, any>; config: Record<string, any> } } };
  assert.deepEqual(patch.machine.registries.mirrors["ghcr.io"], { endpoints: ["https://203.0.113.9:5002"] }, "no skipFallback: the registry itself is the way out");
  assert.deepEqual(Object.keys(patch.machine.registries.mirrors), ["docker.io", "ghcr.io", "registry.k8s.io", "quay.io"]);
  assert.deepEqual(patch.machine.registries.config["203.0.113.9:5001"], { tls: { ca: Buffer.from("PEM").toString("base64") }, auth: { username: "stardust", password: "secret" } });

  // SAFETY: the compiled configuration is plain JSON.
  const withCache = compile(cluster("cache: cache.yaml")) as { variable: Record<string, any>; locals: Record<string, string>; resource: Record<string, Record<string, any>> };
  assert.deepEqual(withCache.variable.registry_mirrors, { type: "string", default: "", sensitive: true });
  const applies = Object.values(withCache.resource.talos_machine_configuration_apply!);
  assert.equal(applies[0]!.config_patches, '${concat([local.patch_0], var.registry_mirrors != "" ? [var.registry_mirrors] : [])}');
  assert.match(withCache.locals.patch_0!, /"hostname":"shop-cp-1"/);
  assert.equal(Object.keys(withCache.locals).length, applies.length);
  const without = compile(cluster()) as { variable?: unknown; resource: Record<string, Record<string, any>> };
  assert.ok(Array.isArray(Object.values(without.resource.talos_machine_configuration_apply!)[0]!.config_patches), "without a cache, as before");
  assert.equal(without.variable, undefined);
});

test("applying a cache waits until every mirror of its registry answers with its password", async () => {
  const { awaitRegistry } = await import("../src/cache/index.js");
  const m = { address: "203.0.113.9", ca: "PEM", username: "stardust", password: "secret" };
  const asked: string[] = [];
  let boots = 2;
  const request = (async (url: string, init: RequestInit) => {
    asked.push(`${url} ${(init.headers as Record<string, string>).authorization}`);
    if (url.includes(":5003") && boots-- > 0) throw new Error("connection refused");
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  assert.match(await awaitRegistry(m, { tries: 5, ms: 0 }, request), /answers at 203\.0\.113\.9, ports 5001 to 5004/);
  assert.ok(asked[0]!.startsWith("https://203.0.113.9:5001/v2/ Basic "));
  assert.equal(Buffer.from(asked[0]!.split("Basic ")[1]!, "base64").toString(), "stardust:secret");
  const never = (async () => new Response("", { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(awaitRegistry(m, { tries: 1, ms: 0 }, never), /does not answer on port 5001, 5002, 5003, 5004.*The clusters still deploy/);
});
