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
  assert.throws(() => parseCache(cacheText("  registry: {}\n")), /Invalid cache spec/);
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

test("a cache is refused with autoscaled pools until the agent in the cluster reads it", async () => {
  const { lint } = await import("../src/lint.js");
  const errors = (rest: string) => lint(cluster(rest)).filter((f) => f.level === "error").map((f) => f.message).join("\n");
  assert.match(errors("cache: cache.yaml"), /autoscaled pools cannot take its Talos image from a cache yet/);
  assert.doesNotMatch(errors(""), /cache/);
});
