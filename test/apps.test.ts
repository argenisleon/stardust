import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import YAML from "yaml";
import { APPS, appManifests, appsToApply, appWarnings, deployApps, deployerManifests, previewApps, registryAuthFor, registryAuthFromEnv, staleObjects, workflowFor } from "../src/apps.js";
import { autoscalerManifests } from "../src/autoscaler.js";
import { followedApps, imagePatch, syncApps, type Followed } from "../src/deployer.js";
import { lint } from "../src/lint.js";
import { authFromDockerConfig, dockerConfig, parseImage, resolveDigest } from "../src/registry.js";
import { domainsOf, parseSpec } from "../src/spec.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER = `sha256:${"b".repeat(64)}`;

const spec = (apps: string, ports = "[{ listen: 80, target: 30080 }, { listen: 443, target: 30443 }]") =>
  parseSpec(`
name: demo
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools:
  - { name: web, count: 2, autoscale: { min: 2, max: 4 }, loadBalancer: { ports: ${ports} } }
providers: { digitalocean: { sshKeys: ["1"] } }
apps:
${apps}`);
const shop = "  - { name: shop, image: ghcr.io/acme/shop, port: 3000, domain: shop.example.com, healthcheck: /health, autoscale: { min: 2, max: 6 }, env: { MODE: production } }";
const worker = "  - { name: worker, image: 'ghcr.io/acme/worker:main', port: 8080, replicas: 1 }";
const find = (items: any[], kind: string) => items.find((i) => i.kind === kind);

/** A registry that knows these tags, and the requests it received. */
function registry(tags: Record<string, string>, opts: { private?: boolean } = {}) {
  const requests: { url: string; authorization?: string }[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
    requests.push({ url, authorization });
    if (url.includes("/token?")) return opts.private && !authorization ? new Response("", { status: 401 }) : Response.json({ token: "t0ken" });
    const digest = tags[url.split("/v2/")[1]!.replace("/manifests/", ":")];
    return digest ? new Response(null, { status: 200, headers: { "docker-content-digest": digest } }) : new Response(null, { status: 404 });
  };
  return { fetch, requests };
}

/** A cluster that records what kubectl was asked, with these app objects in it. */
function cluster(existing: string[] = [], secret = "") {
  const calls: { args: string[]; items?: any[] }[] = [];
  const run = async (args: string[], stdin?: string) => {
    calls.push({ args, ...(stdin ? { items: JSON.parse(stdin).items } : {}) });
    if (args[0] === "get" && args[1] === "secret") return secret;
    if (args[0] === "get") return JSON.stringify({ items: existing.map((k) => ({ kind: k.split("/")[0], metadata: { name: k.split("/")[1] } })) });
    return "";
  };
  return { run, calls, did: () => calls.map((c) => (c.items ? `apply ${c.items.at(-1).kind}` : c.args.slice(0, 2).join(" "))) };
}

test("the spec accepts apps and rejects the ones that could not work", () => {
  const app = spec(shop).apps![0]!;
  assert.deepEqual([app.cpu, app.memory, app.autoscale!.cpuPercent], ["100m", "256Mi", 70]);
  assert.equal(parseSpec("name: a\nprovider: hetzner\nregion: nbg1\nadminCidrs: ['203.0.113.7/32']\ncontrolPlane: {}").apps, undefined);
  const bad = (extra: string, message: RegExp) => assert.throws(() => spec(`  - { name: shop, port: 3000, ${extra} }`), message, extra);
  bad("image: quay.io/acme/shop", /ghcr\.io or a public one in docker\.io/);
  bad("image: docker.io/nginx", /docker\.io\/library\/nginx/);
  assert.equal(spec("  - { name: web, port: 80, image: docker.io/library/nginx:1.29 }").apps![0]!.image, "docker.io/library/nginx:1.29");
  bad("image: ghcr.io/Acme/shop", /lowercase/);
  bad("image: ghcr.io/acme/shop, replicas: 2, autoscale: { min: 1, max: 3 }", /not both/);
  bad("image: ghcr.io/acme/shop, autoscale: { min: 4, max: 3 }", /min must not be greater/);
  bad("image: ghcr.io/acme/shop, memory: 512", /memory/);
  bad("image: ghcr.io/acme/shop, healthcheck: health", /path/);
  bad("image: ghcr.io/acme/shop, domain: 'https://shop.example.com'", /host name/);
  assert.throws(() => spec(`${shop}\n${shop}`), /duplicate app name 'shop'[\s\S]*used by another app/);
  assert.throws(() => spec("  - { name: stardust-deployer, image: ghcr.io/acme/shop, port: 1 }"), /reserved/);
});

test("an app survives a node being drained and a new version", () => {
  const items = appManifests(spec(shop).apps![0]!, `ghcr.io/acme/shop@${DIGEST}`) as any[];
  assert.deepEqual(items.map((i) => i.kind), ["Deployment", "Service", "Ingress", "HorizontalPodAutoscaler", "PodDisruptionBudget"]);
  const deployment = find(items, "Deployment");
  const pod = deployment.spec.template.spec;
  const container = pod.containers[0];
  assert.equal(deployment.spec.replicas, undefined, "applying again must not undo the HPA");
  assert.equal(deployment.spec.strategy.rollingUpdate.maxUnavailable, 0);
  assert.equal(container.lifecycle.preStop.sleep.seconds, 10);
  assert.ok(pod.terminationGracePeriodSeconds > container.lifecycle.preStop.sleep.seconds);
  assert.deepEqual(pod.topologySpreadConstraints[0].matchLabelKeys, ["pod-template-hash"]);
  assert.deepEqual(container.readinessProbe.httpGet, { path: "/health", port: 3000 });
  assert.deepEqual(container.resources, { requests: { cpu: "100m", memory: "256Mi" }, limits: { memory: "256Mi" } });
  assert.deepEqual(container.env, [{ name: "PORT", value: "3000" }, { name: "MODE", value: "production" }]);
  assert.equal(find(items, "PodDisruptionBudget").spec.maxUnavailable, 1);
  assert.deepEqual([find(items, "HorizontalPodAutoscaler").spec.minReplicas, find(items, "HorizontalPodAutoscaler").spec.maxReplicas], [2, 6]);
  for (const i of items) assert.deepEqual([i.metadata.namespace, i.metadata.labels[APPS.label]], [APPS.namespace, "shop"], i.kind);
});

test("the deployment runs a digest and remembers the tag it follows; the domain gets a certificate", () => {
  const items = appManifests(spec(shop).apps![0]!, `ghcr.io/acme/shop@${DIGEST}`, { pullSecret: true }) as any[];
  const deployment = find(items, "Deployment");
  assert.equal(deployment.spec.template.spec.containers[0].image, `ghcr.io/acme/shop@${DIGEST}`);
  assert.equal(deployment.metadata.annotations[APPS.annotation], "ghcr.io/acme/shop");
  assert.deepEqual(deployment.spec.template.spec.imagePullSecrets, [{ name: APPS.registrySecret }]);
  const ingress = find(items, "Ingress");
  assert.equal(ingress.spec.ingressClassName, "traefik");
  assert.equal(ingress.metadata.annotations["cert-manager.io/cluster-issuer"], "letsencrypt");
  assert.deepEqual(ingress.spec.tls[0].hosts, ["shop.example.com"]);
  assert.equal(ingress.spec.rules[0].http.paths[0].backend.service.port.number, find(items, "Service").spec.ports[0].port);
});

test("an app on several domains: every one routed to it and in its one certificate", () => {
  const many = "  - { name: shop, image: ghcr.io/acme/shop, port: 3000, domains: [shop.example.com, www.shop.example.com, acme.example.org] }";
  const app = spec(many).apps![0]!;
  assert.deepEqual(domainsOf(app), ["shop.example.com", "www.shop.example.com", "acme.example.org"]);
  assert.deepEqual(domainsOf(spec(shop).apps![0]!), ["shop.example.com"]);
  assert.deepEqual(domainsOf(spec(worker).apps![0]!), []);
  const ingress = find(appManifests(app, `ghcr.io/acme/shop@${DIGEST}`) as any[], "Ingress");
  assert.deepEqual(ingress.spec.tls, [{ hosts: ["shop.example.com", "www.shop.example.com", "acme.example.org"], secretName: "shop-tls" }]);
  assert.deepEqual(ingress.spec.rules.map((r: any) => r.host), ["shop.example.com", "www.shop.example.com", "acme.example.org"]);
  for (const r of ingress.spec.rules) assert.equal(r.http.paths[0].backend.service.name, "shop");
});

test("the domains of an app: valid host names, each once in the spec, and domain or domains", () => {
  const app = (extra: string, name = "shop") => `  - { name: ${name}, image: ghcr.io/acme/shop, port: 3000, ${extra} }`;
  assert.throws(() => spec(app("domains: [shop.example.com, 'https://www.shop.example.com']")), /host name/);
  assert.throws(() => spec(app("domains: [shop.example.com, www.shop.example.com, shop.example.com]")), /'shop\.example\.com' is listed twice/);
  assert.throws(() => spec(`${app("domains: [shop.example.com, www.shop.example.com]")}\n${app("domain: www.shop.example.com", "blog")}`), /'www\.shop\.example\.com' is used by another app/);
  assert.throws(() => spec(app("domain: shop.example.com, domains: [www.shop.example.com]")), /domain or domains, not both/);
  assert.throws(() => spec(app("domains: []")), /domains/);
  const hundredOne = Array.from({ length: 101 }, (_, i) => `d${i}.example.com`).join(", ");
  assert.throws(() => spec(app(`domains: [${hundredOne}]`)), /at most 100 domains/);
  assert.throws(() => spec("  - { name: jobs, image: ghcr.io/acme/shop, domains: [jobs.example.com] }"), /without port cannot have a domain/);
});

test("an app with one replica has no budget, so its node can drain, and says so", () => {
  const s = spec(worker);
  const items = appManifests(s.apps![0]!, `ghcr.io/acme/worker@${DIGEST}`) as any[];
  assert.deepEqual(items.map((i) => i.kind), ["Deployment", "Service"]);
  assert.equal(find(items, "Deployment").spec.template.spec.imagePullSecrets, undefined);
  assert.deepEqual(find(items, "Deployment").spec.template.spec.containers[0].readinessProbe.tcpSocket, { port: 8080 });
  assert.match(appWarnings(s)[0]!, /single replica/);
  assert.ok(lint(s).some((f) => f.level === "warning" && /single replica/.test(f.message)));
  assert.deepEqual(appWarnings(spec(shop)), []);
  assert.match(appWarnings(spec(shop, "[{ listen: 443, target: 30443 }]"))[0]!, /certificates/);
});

test("an app without port runs in the background, with its own command and time to stop", () => {
  const jobs = "  - { name: jobs, image: ghcr.io/acme/shop, command: [php, artisan, 'queue:work'], stopSeconds: 420, replicas: 2 }";
  const clock = "  - { name: clock, image: ghcr.io/acme/shop, command: [php, artisan, 'schedule:work'], replicas: 1 }";
  const s = spec(`${shop}
${jobs}
${clock}`);
  const [, j, c] = s.apps!;
  const items = appManifests(j!, `ghcr.io/acme/shop@${DIGEST}`) as any[];
  assert.deepEqual(items.map((i) => i.kind), ["Deployment", "PodDisruptionBudget"]);
  const deployment = find(items, "Deployment");
  const pod = deployment.spec.template.spec;
  const container = pod.containers[0];
  assert.deepEqual(container.args, ["php", "artisan", "queue:work"]);
  assert.equal(container.command, undefined, "the ENTRYPOINT of the image still runs");
  for (const field of ["ports", "readinessProbe", "lifecycle"]) assert.equal(container[field], undefined, field);
  assert.deepEqual(container.env, []);
  assert.equal(pod.terminationGracePeriodSeconds, 420);
  assert.equal(deployment.spec.strategy.type, "RollingUpdate");

  // A single scheduler: the new one starts after the old one stops, and that is not a warning.
  const alone = find(appManifests(c!, `ghcr.io/acme/shop@${DIGEST}`), "Deployment") as any;
  assert.deepEqual(alone.spec.strategy, { type: "Recreate" });
  assert.equal(alone.spec.template.spec.terminationGracePeriodSeconds, 30);
  assert.deepEqual(appWarnings(s), []);
  assert.equal(find(appManifests(s.apps![0]!, "x"), "Deployment").spec.template.spec.terminationGracePeriodSeconds, 40);

  assert.throws(() => spec("  - { name: jobs, image: ghcr.io/acme/shop, domain: jobs.example.com }"), /without port cannot have a domain/);
  assert.throws(() => spec("  - { name: jobs, image: ghcr.io/acme/shop, healthcheck: /up }"), /without port cannot have a healthcheck/);
  assert.throws(() => spec("  - { name: jobs, image: ghcr.io/acme/shop, command: [] }"), /command/);
});

test("an app's own metrics: annotations vmagent reads, a port of their own, or kept out", () => {
  const pod = (app: string) => find(appManifests(spec(app).apps![0]!, `ghcr.io/acme/shop@${DIGEST}`), "Deployment").spec.template;
  const same = pod("  - { name: web, image: ghcr.io/acme/shop, port: 3000, metrics: {} }");
  assert.deepEqual(same.metadata.annotations, { "prometheus.io/scrape": "true", "prometheus.io/port": "3000", "prometheus.io/path": "/metrics" });
  assert.deepEqual(same.spec.containers[0].ports, [{ containerPort: 3000 }]);
  // A worker serves them on a port of its own, which the container must declare.
  const worker = pod("  - { name: jobs, image: ghcr.io/acme/shop, command: [work], metrics: { port: 9100, path: /stats } }");
  assert.deepEqual(worker.metadata.annotations, { "prometheus.io/scrape": "true", "prometheus.io/port": "9100", "prometheus.io/path": "/stats" });
  assert.deepEqual(worker.spec.containers[0].ports, [{ name: "metrics", containerPort: 9100 }]);
  // Off: a port named metrics is not read either.
  const off = pod("  - { name: web, image: ghcr.io/acme/shop, port: 3000, metrics: { enabled: false } }");
  assert.deepEqual(off.metadata.annotations, { "prometheus.io/scrape": "false" });
  assert.equal(pod(shop).metadata.annotations, undefined);
  assert.throws(() => spec("  - { name: jobs, image: ghcr.io/acme/shop, metrics: {} }"), /without port needs metrics.port/);
  assert.doesNotThrow(() => spec("  - { name: jobs, image: ghcr.io/acme/shop, metrics: { enabled: false } }"));
});

test("the plan of the apps says whose metrics are read, since adding them replaces the replicas once", async () => {
  const said = (app: string) => previewApps(spec(app), cluster().run);
  assert.match(await said("  - { name: web, image: ghcr.io/acme/shop, port: 3000, metrics: {} }"), /its metrics read at :3000\/metrics/);
  assert.match(await said("  - { name: web, image: ghcr.io/acme/shop, command: [w], metrics: { port: 9100, path: /stats } }"), /its metrics read at :9100\/stats/);
  assert.match(await said("  - { name: web, image: ghcr.io/acme/shop, port: 3000, metrics: { enabled: false } }"), /its metrics not read/);
  assert.doesNotMatch(await said(shop), /metrics/);
});

test("the deployer can only change deployments of its namespace", () => {
  const items = deployerManifests() as any[];
  assert.ok(!items.some((i) => i.kind.startsWith("ClusterRole")));
  assert.deepEqual(find(items, "Role").rules, [{ apiGroups: ["apps"], resources: ["deployments"], verbs: ["get", "list", "patch"] }]);
  const pod = find(items, "Deployment").spec.template.spec;
  assert.equal(pod.volumes[0].secret.optional, true, "it starts while every image is public");
  assert.equal(pod.containers[0].securityContext.readOnlyRootFilesystem, true);
});

test("node autoscaling does not receive the apps, which an earlier agent would reject", () => {
  const config = autoscalerManifests(spec(shop), {}).find((m) => m.kind === "ConfigMap") as any;
  assert.doesNotMatch(config.data["spec.yaml"], /apps|shop/);
  assert.match(config.data["spec.yaml"], /autoscale:/);
});

test("the registry is asked for the digest of a tag, with the token when there is one", async () => {
  assert.deepEqual(parseImage("ghcr.io/acme/shop"), { registry: "ghcr.io", repository: "acme/shop", tag: "latest" });
  assert.deepEqual(parseImage(`ghcr.io/acme/team/shop@${DIGEST}`), { registry: "ghcr.io", repository: "acme/team/shop", digest: DIGEST });
  const open = registry({ "acme/shop:latest": DIGEST });
  assert.equal(await resolveDigest("ghcr.io/acme/shop", undefined, open.fetch), DIGEST);
  assert.match(open.requests[0]!.url, /^https:\/\/ghcr\.io\/token\?service=ghcr\.io&scope=repository%3Aacme%2Fshop%3Apull$/);
  assert.deepEqual([open.requests[1]!.url, open.requests[1]!.authorization], ["https://ghcr.io/v2/acme/shop/manifests/latest", "Bearer t0ken"]);
  await assert.rejects(resolveDigest("ghcr.io/acme/shop:v2", undefined, open.fetch), /does not exist yet/);
  open.requests.length = 0;
  assert.equal(await resolveDigest(`ghcr.io/acme/shop@${OTHER}`, undefined, open.fetch), OTHER);
  assert.deepEqual(open.requests, [], "a pinned image is not looked up");

  const closed = registry({ "acme/shop:latest": DIGEST }, { private: true });
  await assert.rejects(resolveDigest("ghcr.io/acme/shop", undefined, closed.fetch), /a token is needed/);
  const auth = { username: "me", password: "p:at" };
  assert.equal(await resolveDigest("ghcr.io/acme/shop", auth, closed.fetch), DIGEST);
  assert.deepEqual(authFromDockerConfig(dockerConfig("ghcr.io", auth), "ghcr.io"), auth);
  assert.deepEqual(authFromDockerConfig(JSON.stringify({ auths: { "ghcr.io": { auth: Buffer.from("me:p:at").toString("base64") } } }), "ghcr.io"), auth);
  assert.equal(authFromDockerConfig(dockerConfig("ghcr.io", auth), "docker.io"), undefined);
});

test("a Docker Hub image is looked up anonymously, and the token of ghcr.io never goes there", async () => {
  const hub = registry({ "library/nginx:1.29": DIGEST });
  assert.equal(await resolveDigest("docker.io/library/nginx:1.29", { username: "me", password: "ghcr-secret" }, hub.fetch), DIGEST);
  assert.match(hub.requests[0]!.url, /^https:\/\/auth\.docker\.io\/token\?service=registry\.docker\.io&scope=repository%3Alibrary%2Fnginx%3Apull$/);
  assert.equal(hub.requests[0]!.authorization, undefined, "no token sent to Docker Hub");
  assert.equal(hub.requests[1]!.url, "https://registry-1.docker.io/v2/library/nginx/manifests/1.29");
  await assert.rejects(resolveDigest("quay.io/acme/shop", undefined, hub.fetch), /only images in ghcr\.io and docker\.io/);
});

test("the deployer changes an app only when its tag points to another image", async () => {
  const apps: Followed[] = [
    { name: "shop", follows: "ghcr.io/acme/shop", current: `ghcr.io/acme/shop@${DIGEST}` },
    { name: "worker", follows: "ghcr.io/acme/worker:main", current: `ghcr.io/acme/worker@${DIGEST}` },
    { name: "pinned", follows: `ghcr.io/acme/old@${DIGEST}`, current: `ghcr.io/acme/old@${DIGEST}` },
    { name: "broken", follows: "ghcr.io/acme/missing", current: `ghcr.io/acme/missing@${DIGEST}` },
  ];
  const tags: Record<string, string> = { "ghcr.io/acme/shop": DIGEST, "ghcr.io/acme/worker:main": OTHER };
  const set: string[] = [];
  const logs: string[] = [];
  const asked: string[] = [];
  const deps = {
    list: async () => apps,
    digest: async (image: string) => {
      asked.push(image);
      if (!tags[image]) throw new Error("does not exist yet");
      return tags[image]!;
    },
    setImage: async (name: string, image: string) => void set.push(`${name}=${image}`),
    log: (m: string) => void logs.push(m),
  };
  const problems = new Map<string, string>();
  assert.deepEqual(await syncApps(deps, problems), ["worker"]);
  assert.deepEqual(set, [`worker=ghcr.io/acme/worker@${OTHER}`]);
  assert.ok(!asked.some((a) => a.includes("old")), "a pinned app is left alone");
  await syncApps(deps, problems);
  assert.equal(logs.filter((l) => l.startsWith("broken")).length, 1, "the same problem is logged once");
  tags["ghcr.io/acme/missing"] = DIGEST;
  await syncApps(deps, problems);
  assert.match(logs.at(-1)!, /broken: working again/);
});

test("the deployer reads the apps out of the deployments and patches only the image", () => {
  const list = JSON.stringify({
    items: [
      { metadata: { name: "shop", annotations: { [APPS.annotation]: "ghcr.io/acme/shop" } }, spec: { template: { spec: { containers: [{ name: "app", image: "x" }] } } } },
      { metadata: { name: "going", deletionTimestamp: "now", annotations: { [APPS.annotation]: "ghcr.io/acme/shop" } }, spec: { template: { spec: { containers: [{ name: "app", image: "x" }] } } } },
      { metadata: { name: "other" }, spec: { template: { spec: { containers: [{ name: "app", image: "x" }] } } } },
    ],
  });
  assert.deepEqual(followedApps(list), [{ name: "shop", follows: "ghcr.io/acme/shop", current: "x" }]);
  assert.deepEqual(imagePatch("y"), { spec: { template: { spec: { containers: [{ name: "app", image: "y" }] } } } });
});

test("deploying checks every image first, then installs, deletes what the spec dropped and sets the replicas", async () => {
  const both = spec(`${shop}\n${worker}`);
  const missing = cluster();
  await assert.rejects(deployApps(both, missing.run, { fetch: registry({ "acme/shop:latest": DIGEST }).fetch }), /worker:main does not exist yet/);
  assert.deepEqual(missing.did(), ["get secret"], "nothing was changed");

  const c = cluster(["Deployment/shop", "Deployment/gone", "Service/gone", "HorizontalPodAutoscaler/worker"]);
  const reg = registry({ "acme/shop:latest": DIGEST, "acme/worker:main": OTHER }, { private: true });
  const out = await deployApps(both, c.run, { fetch: reg.fetch, auth: { username: "me", password: "pat" }, sleep: async () => {} });
  const did = c.did();
  assert.ok(did.indexOf("apply ClusterIssuer") < did.indexOf("apply Secret"), "the ingress first");
  const applied = c.calls.flatMap((x) => x.items ?? []);
  assert.equal(applied.find((i) => i.kind === "Secret").type, "kubernetes.io/dockerconfigjson");
  const images = applied.filter((i) => i.kind === "Deployment" && i.metadata.labels[APPS.label]).map((i) => i.spec.template.spec.containers[0].image);
  assert.deepEqual(images, [`ghcr.io/acme/shop@${DIGEST}`, `ghcr.io/acme/worker@${OTHER}`]);
  const deleted = c.calls.find((x) => x.args[0] === "delete")!.args;
  assert.deepEqual(deleted.slice(1, 4), ["deployment/gone", "horizontalpodautoscaler/worker", "service/gone"]);
  const scaled = c.calls.filter((x) => x.args[0] === "scale").map((x) => `${x.args[1]} ${x.args.at(-1)}`);
  assert.deepEqual(scaled, ["deployment/worker --replicas=1"], "an app with an HPA is not scaled by hand");
  assert.ok(did.lastIndexOf("scale deployment/worker") > did.indexOf("delete deployment/gone"));
  assert.match(out, /shop: ghcr\.io\/acme\/shop, 2 to 6 replicas[^\n]*https:\/\/shop\.example\.com/);
  assert.match(out, /within a minute/);
  assert.doesNotMatch(JSON.stringify(applied.filter((i) => i.kind !== "Secret")), /"pat"|bWU6cGF0/);
});

test("the token kept in the cluster is used again, and without domains no ingress is installed", async () => {
  const stored = JSON.stringify({ data: { ".dockerconfigjson": Buffer.from(dockerConfig("ghcr.io", { username: "me", password: "pat" })).toString("base64") } });
  const c = cluster([], stored);
  const reg = registry({ "acme/worker:main": DIGEST }, { private: true });
  await deployApps(spec(worker), c.run, { fetch: reg.fetch });
  assert.match(reg.requests[0]!.authorization!, /^Basic /);
  const applied = c.calls.flatMap((x) => x.items ?? []);
  assert.ok(!applied.some((i) => i.kind === "Secret" || i.kind === "ClusterIssuer" || i.metadata.name === "traefik"));
  assert.deepEqual(applied.find((i) => i.metadata.name === "worker" && i.kind === "Deployment").spec.template.spec.imagePullSecrets, [{ name: APPS.registrySecret }]);
  assert.throws(() => registryAuthFromEnv({ STARDUST_REGISTRY_TOKEN: "pat" }), /both/);
  assert.equal(registryAuthFromEnv({}), undefined);
  // A half-set token only matters to a spec with apps: apply of one without them goes on.
  assert.equal(registryAuthFor({ apps: [] }, { STARDUST_REGISTRY_TOKEN: "pat" }), undefined);
  assert.throws(() => registryAuthFor({ apps: [{}] }, { STARDUST_REGISTRY_TOKEN: "pat" }), /both/);
});

test("a deployer that does not start is reported, not hidden", async () => {
  const c = cluster();
  const run = async (args: string[], stdin?: string) => {
    if (args[0] === "rollout" && args[2] === `deployment/${APPS.deployer}`) throw new Error("timed out waiting");
    return c.run(args, stdin);
  };
  const out = await deployApps(spec(worker), run, { fetch: registry({ "acme/worker:main": DIGEST }).fetch });
  assert.match(out, /Warning: the deployer did not start[^\n]*timed out/);
});

test("the preview names what would be deleted and changes nothing", async () => {
  const c = cluster(["Deployment/shop", "Ingress/shop", "Deployment/gone"]);
  const out = await previewApps(spec(worker), c.run);
  assert.match(out, /Would DELETE[^\n]*deployment\/gone, deployment\/shop, ingress\/shop, secret\/shop-tls\./);
  assert.ok(c.calls.every((x) => x.args[0] === "get"));
  const none = parseSpec("name: a\nprovider: hetzner\nregion: nbg1\nadminCidrs: ['203.0.113.7/32']\ncontrolPlane: {}");
  assert.match(await previewApps(none, cluster(["Deployment/shop"]).run), /^Cluster 'a' would have no apps\.\nWould DELETE[^\n]*deployment\/shop\./);
  assert.deepEqual(await staleObjects(spec(shop), cluster(["Deployment/shop", "Ingress/shop"]).run), []);
  assert.match(await previewApps(none, cluster().run), /nothing to do/);
  // Promoting a version: the reviewer sees the image that runs now.
  const runs = (image: string) => async () => JSON.stringify({ items: [{ kind: "Deployment", metadata: { name: "shop", annotations: { "stardust.dev/image": image } } }] });
  const changed = await previewApps(spec(shop), runs("ghcr.io/acme/shop:old"));
  assert.ok(changed.includes("    image changes: it runs ghcr.io/acme/shop:old"), changed);
  assert.doesNotMatch(await previewApps(spec(shop), runs(spec(shop).apps![0]!.image)), /image changes/);
});

test("the preview says which plain variables change, and nothing when they are the same", async () => {
  const app = spec(shop).apps![0]!;
  const want: Record<string, string> = { ...(app.port !== undefined ? { PORT: String(app.port) } : {}), ...app.env };
  const runs = (env: Record<string, string>) => async () =>
    JSON.stringify({ items: [{ kind: "Deployment", metadata: { name: "shop", annotations: { "stardust.dev/image": app.image } }, spec: { template: { spec: { containers: [{ name: "app", env: Object.entries(env).map(([name, value]) => ({ name, value })) }] } } } }] });
  assert.doesNotMatch(await previewApps(spec(shop), runs(want)), /env changes/);
  const first = "MODE";
  const out = await previewApps(spec(shop), runs({ ...want, [first]: "old", GONE: "1" }));
  assert.ok(out.includes("    env changes: removes GONE; MODE: old -> production"), out);
  const { [first]: _, ...without } = want;
  assert.match(await previewApps(spec(shop), runs(without)), new RegExp(`env changes: adds ${first}=`));
});

test("the workflow pushes the tag the cluster follows and one that never moves", () => {
  const text = workflowFor(spec(worker).apps![0]!);
  const workflow = YAML.parse(text);
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.deepEqual(workflow.permissions, { contents: "read", packages: "write" });
  const build = workflow.jobs.image.steps.at(-1).with;
  assert.deepEqual(build.tags.trim().split("\n"), ["ghcr.io/acme/worker:main", "ghcr.io/acme/worker:${{ github.sha }}"]);
  assert.match(workflowFor(spec(shop).apps![0]!, "release"), /branches: \["release"\][\s\S]*ghcr\.io\/acme\/shop:latest/);
  assert.throws(() => workflowFor(spec(`  - { name: old, image: 'ghcr.io/acme/old@${DIGEST}', port: 1 }`).apps![0]!), /pinned/);
  assert.equal(workflow.on.push.paths, undefined);

  // An app in a folder of a larger repository is built from there, and only when it changes.
  const nested = YAML.parse(workflowFor(spec(worker).apps![0]!, "main", "./apps\\worker/"));
  assert.deepEqual(nested.on.push.paths, ["apps/worker/**"]);
  assert.equal(nested.jobs.image.steps.at(-1).with.context, "apps/worker");
  assert.throws(() => workflowFor(spec(worker).apps![0]!, "main", "../other"), /inside the repository/);

  // Another Dockerfile, as a path from the root of the repository.
  const other = YAML.parse(workflowFor(spec(worker).apps![0]!, "main", ".", ".\\Dockerfile.production"));
  assert.deepEqual([other.jobs.image.steps.at(-1).with.context, other.jobs.image.steps.at(-1).with.file], [".", "Dockerfile.production"]);
  assert.equal(build.file, undefined);
  assert.throws(() => workflowFor(spec(worker).apps![0]!, "main", ".", "../Dockerfile"), /--dockerfile/);
});

test("the example with apps is valid and leads to the ingress", () => {
  const example = parseSpec(readFileSync(new URL("../examples/digitalocean-apps.yaml", import.meta.url), "utf8"));
  assert.ok(example.apps!.length > 0);
  assert.deepEqual(appWarnings(example), []);
  assert.deepEqual(lint(example).filter((f) => f.level === "error"), []);
});

test("apply deploys the apps when the spec has the section, or the cluster had apps before", () => {
  const none = parseSpec("name: a\nprovider: hetzner\nregion: nbg1\nadminCidrs: ['203.0.113.7/32']\ncontrolPlane: {}");
  const empty = { ...none, apps: [] };
  const some = spec(worker);
  assert.equal(appsToApply(some, undefined), true);
  assert.equal(appsToApply(empty, undefined), true, "apps: [] deletes them all");
  assert.equal(appsToApply(none, undefined), false, "a cluster without apps is left alone");
  assert.equal(appsToApply(none, some), true, "removing the section deletes the apps it had");
  assert.equal(appsToApply(undefined, some), false);
});

test("each branch that is built has a workflow file of its own, so a branch per environment fits in one repository", async () => {
  const { workflowFile } = await import("../src/apps.js");
  assert.equal(workflowFile("web"), ".github/workflows/build-web.yml");
  assert.equal(workflowFile("web", "main"), ".github/workflows/build-web.yml");
  assert.equal(workflowFile("web", "develop"), ".github/workflows/build-web-develop.yml");
  assert.equal(workflowFile("web", "release/1.x"), ".github/workflows/build-web-release-1.x.yml");
});

test("a standby lists its apps without a port as stopped, not as running", async () => {
  const queue = "  - { name: queue, image: 'ghcr.io/acme/worker:main', command: [work], replicas: 1 }";
  const both = spec(`${shop}\n${queue}`);
  const standing = { ...both, standby: { of: "a.yaml", databases: [] } };
  const out = await deployApps(standing, cluster().run, { fetch: registry({ "acme/shop:latest": DIGEST, "acme/worker:main": OTHER }).fetch, sleep: async () => {} });
  const running = out.split("Stopped while")[0]!;
  assert.match(running, /Running:\n  shop/);
  assert.doesNotMatch(running, /queue/);
  assert.match(out, /Stopped while this cluster stands by, until failover: queue\./);
});
