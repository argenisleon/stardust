import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { changeSecrets } from "../src/secrets.js";
import { collectAccounts, inventory } from "../src/inventory/index.js";
import { ownerOf, scanAccounts } from "../src/inventory/providers.js";
import { discover } from "../src/inventory/discover.js";
import { clusterEntry, forget, readRegistry, record, resolveEntry } from "../src/inventory/registry.js";
import { clusterTarget, witnessTarget } from "../src/inventory/targets.js";
import { parseSpec } from "../src/spec.js";
import { tempDir } from "./tmp.js";

const PW = "a-password-of-16-chars";
const SPEC = `
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ['203.0.113.7/32']
controlPlane: {}
pools: [{ name: web, size: small, count: 2 }]
platform: { storage: true, telemetry: { witness: vigia.yaml } }
`;
const WITNESS = "witness:\n  name: vigia\n  provider: vultr\n  region: ewr\n  adminCidrs: ['203.0.113.7/32']\n  telemetry: {}\n";

const home = () => ({ STARDUST_HOME: tempDir("stardust-home-") });

/** A folder deployed from: the spec and its witness, and the state of shop as apply leaves it. */
function deployedFolder(): string {
  const folder = tempDir("stardust-deployed-");
  mkdirSync(path.join(folder, "specs"));
  writeFileSync(path.join(folder, "specs", "shop.yaml"), SPEC);
  writeFileSync(path.join(folder, "specs", "vigia.yaml"), WITNESS);
  const dir = path.join(folder, ".stardust", "shop");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "applied.yaml"), SPEC);
  writeFileSync(path.join(dir, "plan-folder.json"), JSON.stringify({ baseDir: path.join(folder, "specs") }));
  const wdir = path.join(folder, ".stardust", "witness-vigia");
  mkdirSync(wdir, { recursive: true });
  writeFileSync(path.join(wdir, "terraform.tfstate"), JSON.stringify({ resources: [{ type: "vultr_instance" }], outputs: { url: { value: "https://203.0.113.5" }, ca: { value: "CA" } } }));
  // Destroyed: its folder stays, without an applied spec.
  mkdirSync(path.join(folder, ".stardust", "gone"), { recursive: true });
  return folder;
}

test("the list: apply records, destroy forgets, a name resolves; an unknown or repeated one lists what there is", async () => {
  const env = home();
  const spec = parseSpec(SPEC);
  await record(await clusterEntry(spec, "/a/.stardust/shop", "/a/shop.yaml"), env);
  await record(await clusterEntry(spec, "/a/.stardust/shop", "/a/shop.yaml"), env);
  assert.equal((await readRegistry(env)).length, 1, "the same folder of state is one entry");
  const e = await resolveEntry("cluster", "shop", env);
  assert.equal(e.provider, "digitalocean");
  assert.ok(Object.values(e.monthly)[0]! > 0);
  await assert.rejects(resolveEntry("cluster", "nope", env), /No cluster named 'nope'.*shop \(digitalocean nyc3/);
  await record(await clusterEntry(spec, "/b/.stardust/shop"), env);
  await assert.rejects(resolveEntry("cluster", "shop", env), /There are 2 clusters named 'shop'/);
  await forget("cluster", "/b/.stardust/shop", env);
  await forget("cluster", "/a/.stardust/shop", env);
  assert.deepEqual(await readRegistry(env), []);
});

test("backfill: a folder deployed from before the list existed adds its clusters and witnesses, with their specs; a destroyed one is left out", async () => {
  const env = home();
  const folder = deployedFolder();
  const added = await discover(folder, env);
  assert.deepEqual(added.map((e) => `${e.kind} ${e.name}`).sort(), ["cluster shop", "witness vigia"]);
  const shop = added.find((e) => e.name === "shop")!;
  assert.equal(shop.specFile, path.join(folder, "specs", "shop.yaml"));
  assert.equal(shop.witness?.name, "vigia");
  assert.equal(added.find((e) => e.name === "vigia")!.specFile, path.join(folder, "specs", "vigia.yaml"));
  assert.deepEqual(await discover(folder, env), [], "once in the list, not added again");
});

test("by name: the read tools find the spec and the folder of state the list says, wherever this process runs", async () => {
  const folder = deployedFolder();
  const before = process.env.STARDUST_HOME;
  process.env.STARDUST_HOME = home().STARDUST_HOME;
  try {
    await discover(folder);
    const t = await clusterTarget({ cluster: "shop" });
    assert.equal(t.dir, path.join(folder, ".stardust", "shop"));
    assert.equal(t.baseDir, path.join(folder, "specs"));
    const wt = await witnessTarget({ cluster: "shop" });
    assert.equal(wt.w.name, "vigia");
    assert.equal(wt.dir, path.join(folder, ".stardust", "witness-vigia"));
    await assert.rejects(clusterTarget({ cluster: "shop", specFile: "x.yaml" }), /not both/);
  } finally {
    if (before === undefined) delete process.env.STARDUST_HOME;
    else process.env.STARDUST_HOME = before;
  }
});

test("whose a resource is: by the tags, labels and names stardust gives them", () => {
  assert.deepEqual(ownerOf(["stardust-shop"], "shop-cp-1"), { kind: "cluster", name: "shop" });
  assert.deepEqual(ownerOf(["stardust-shop-volumes"], "pvc-1"), { kind: "cluster", name: "shop" });
  assert.deepEqual(ownerOf([], "stardust-witness-vigia"), { kind: "witness", name: "vigia" });
  assert.deepEqual(ownerOf([], "stardust-telemetry-vigia"), { kind: "witness", name: "vigia" });
  assert.deepEqual(ownerOf([], "stardust-cache-c1"), { kind: "cache", name: "c1" });
  assert.deepEqual(ownerOf([], "stardust-shop-pvc-0123456789abcdef"), { kind: "cluster", name: "shop" });
  assert.deepEqual(ownerOf([], "shop-talos-v1.14.7"), { kind: "cluster", name: "shop" });
  assert.equal(ownerOf(["web"], "my-own-droplet"), undefined);
});

/** DigitalOcean with shop's machines and balancer, the droplets of a test destroyed half way, and someone else's. */
function digitalOcean(calls: string[]): typeof fetch {
  const body: Record<string, unknown> = {
    "/droplets": { droplets: [
      { id: 1, name: "shop-cp-1", tags: ["stardust-shop"], size_slug: "s-2vcpu-4gb", region: { slug: "nyc3" }, size: { price_monthly: 24 } },
      { id: 2, name: "tok3-web-1", tags: ["stardust-tok3"], size_slug: "s-2vcpu-4gb", region: { slug: "nyc1" }, size: { price_monthly: 24 } },
      { id: 3, name: "mine", tags: [], size_slug: "s-1vcpu-1gb", region: { slug: "nyc1" }, size: { price_monthly: 6 } },
    ] },
    "/load_balancers": { load_balancers: [{ id: "lb1", name: "tok3-api", droplet_ids: [], region: { slug: "nyc1" }, size_unit: 1 }] },
    "/volumes": { volumes: [{ id: "v1", name: "pvc-9", tags: ["stardust-tok3-volumes"], size_gigabytes: 10, region: { slug: "nyc1" } }] },
  };
  return (async (url: string | URL | Request) => {
    const u = new URL(String(url));
    calls.push(u.pathname);
    const key = u.pathname.replace("/v2", "");
    if (key === "/images") return new Response("forbidden", { status: 403 });
    return Response.json(body[key] ?? {});
  }) as typeof fetch;
}

test("the scan of an account: only GETs, what is stardust's grouped by owner, a kind it may not read is a note", async () => {
  const calls: string[] = [];
  const scan = await scanAccounts([{ provider: "digitalocean", token: "t", from: ["env"] }], digitalOcean(calls));
  assert.deepEqual(scan.found.map((f) => `${f.owner.name} ${f.what.split(" (")[0]}`), ["shop droplet shop-cp-1", "tok3 droplet tok3-web-1", "tok3 load balancer tok3-api", "tok3 volume pvc-9"]);
  assert.match(scan.notes.join("\n"), /digitalocean: could not list images \(HTTP 403\)/);
});

test("inventory: each entry checked, what is left over and still billing, the gone ones, and a total; nothing deleted", async () => {
  const env = { ...home(), DIGITALOCEAN_TOKEN: "t" };
  const folder = deployedFolder();
  await record({ kind: "cluster", name: "old", provider: "digitalocean", region: "nyc3", workdir: path.join(folder, ".stardust", "old"), changedAt: "2026-12-01T00:00:00Z", monthly: { USD: 10 } }, env);
  const calls: string[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("203.0.113.5")) return new Response("ok");
    assert.ok(!init?.method || init.method === "GET");
    return digitalOcean(calls)(url, init);
  }) as typeof fetch;
  const out = await inventory({ env, request, folders: [folder], clusterAnswers: async () => "ok" });
  assert.match(out, /cluster 'shop': digitalocean nyc3; answers \(API \/readyz ok\); in digitalocean: 1 resource\(s\)/);
  assert.match(out, /witness 'vigia': vultr ewr; answers \(https:\/\/203\.0\.113\.5\/health\); not checked in vultr/);
  assert.match(out, /cluster 'old': .*no applied spec.*GONE: nothing of it found in digitalocean/);
  assert.match(out, /- digitalocean, cluster 'tok3': about 37\.00 USD\/month/);
  assert.match(out, /What to do: .*destroy_plan/);
  assert.doesNotMatch(out, /mine/);
  assert.match(out, /Total: about .* USD\/month, of which 37\.00 USD is left over/);
});

test("accounts: the tokens of the environment and of every credentials file, each once", async () => {
  const env = { ...home(), STARDUST_SECRETS_PASSWORD: PW, DIGITALOCEAN_TOKEN: "same" };
  const dir = path.join(env.STARDUST_HOME, "credentials");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "a.enc"), changeSecrets(undefined, PW, { set: { DIGITALOCEAN_TOKEN: "same" } }).text);
  writeFileSync(path.join(dir, "witness-b.enc"), changeSecrets(undefined, PW, { set: { VULTR_API_KEY: "v" } }).text);
  const { accounts, notes } = await collectAccounts(env, fetch);
  assert.deepEqual(accounts.map((a) => `${a.provider} ${a.from.join(",")}`), ["digitalocean the environment,a", "vultr witness-b"]);
  assert.deepEqual(notes, []);
  const without = await collectAccounts({ STARDUST_HOME: env.STARDUST_HOME }, fetch);
  assert.match(without.notes[0]!, /2 encrypted credentials file\(s\).*not opened/);
});
