import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tempDir } from "./tmp.js";
import { test } from "node:test";
import { ADDON_DEPLOYMENTS } from "../src/catalog.js";
import { compile } from "../src/compile.js";
import * as engine from "../src/engine.js";
import { formatRollout, planRollout, RolloutError, runRollout, type Runner, type Step } from "../src/rollout.js";
import { scale } from "../src/scale.js";
import { expandNodes, parseSpec, type Spec } from "../src/spec.js";

const spec = (cp: number, web: number, size = "small", extra = "") =>
  parseSpec(`
name: demo
adminCidrs: ["203.0.113.7/32"]
provider: hetzner
region: nbg1
controlPlane: { count: ${cp} }
pools:
  - { name: web, count: ${web}, size: ${size}, loadBalancer: { ports: [{ listen: 443, target: 30443 }] } }
${extra}`);

const brief = (steps: Step[]) =>
  steps.map((s) => (s.kind === "apply" ? `apply[${s.nodes.filter((n) => n.group === "web").map((n) => n.size[0]).join("")}]${s.nodes.filter((n) => n.detached).map((n) => ` -${n.name.replace("demo-", "")}`).join("")}` : s.kind === "waitEtcd" ? "waitEtcd" : s.kind === "settle" ? `settle:${s.seconds}` : `${s.kind}:${s.node.replace("demo-", "")}`));

/** Lowest number of schedulable web nodes at any point of the rollout. */
function minCapacity(steps: Step[], initial: number): number {
  const out = new Set<string>();
  let present = initial;
  let min = initial;
  for (const s of steps) {
    if (s.kind === "apply") {
      const names = s.nodes.filter((n) => n.group === "web").map((n) => n.name);
      present = names.length;
      for (const gone of [...out].filter((n) => !names.includes(n))) out.delete(gone);
    }
    if (s.kind === "drain" && s.node.includes("-web-")) out.add(s.node);
    if (s.kind === "uncordon") out.delete(s.node);
    // A node counts once it is Ready; one just added is not counted until then, which only lowers the estimate.
    min = Math.min(min, present - out.size);
  }
  return min;
}

test("vertical scaling resizes one drained node at a time behind a temporary node", () => {
  const plan = planRollout(spec(3, 2), spec(3, 2, "large"));
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(brief(plan.steps), [
    "apply[ssl]", "waitReady:web-3",
    "drain:web-1", "settle:70", "apply[ssl] -web-1", "settle:30", "apply[lsl] -web-1", "waitReady:web-1", "uncordon:web-1", "apply[lsl]",
    "drain:web-2", "settle:70", "apply[lsl] -web-2", "settle:30", "apply[lll] -web-2", "waitReady:web-2", "uncordon:web-2", "apply[lll]",
    "drain:web-3", "settle:70", "apply[lll] -web-3", "settle:30", "apply[ll]", "forget:web-3",
    "apply[ll]",
  ]);
  assert.ok(minCapacity(plan.steps, 2) >= 2, "capacity never drops below the pool size");
  const removal = plan.steps.find((s) => s.kind === "apply" && s.title.startsWith("Remove the temporary"));
  assert.deepEqual(removal?.kind === "apply" && removal.removes, ["web_3"]);
  assert.ok(plan.steps.filter((s) => s.kind === "waitReady" && s.node.endsWith("web-1")).every((s) => s.kind === "waitReady" && s.rebooted));
});

test("a single-node pool can still be resized online thanks to the temporary node", () => {
  const plan = planRollout(spec(3, 1), spec(3, 1, "medium"));
  assert.deepEqual(plan.blockers, []);
  assert.ok(minCapacity(plan.steps, 1) >= 1);
  assert.match(planRollout(spec(3, 1), spec(3, 1, "medium"), { surge: false }).blockers.join(" "), /single node and surge is disabled/);
});

test("horizontal scaling adds before use and drains before removal", () => {
  const out = planRollout(spec(3, 2), spec(3, 4));
  assert.deepEqual(brief(out.steps), ["apply[ssss]", "waitReady:web-3", "waitReady:web-4", "apply[ssss]"]);

  const inn = planRollout(spec(3, 4), spec(3, 2));
  assert.deepEqual(brief(inn.steps), ["drain:web-4", "drain:web-3", "apply[ssss] -web-3 -web-4", "settle:30", "apply[ss]", "forget:web-3", "forget:web-4", "apply[ss]"]);
  const removal = inn.steps[4];
  assert.deepEqual(removal?.kind === "apply" && removal.removes, ["web_3", "web_4"]);
});

test("a load balancer always keeps nodes, and every node returns to it", () => {
  const changes: [Spec, Spec, number][] = [
    [spec(3, 1), spec(3, 1, "medium"), 1], [spec(3, 2), spec(3, 2, "medium"), 2], [spec(3, 2), spec(3, 3, "medium"), 2],
    [spec(3, 4), spec(3, 2, "medium"), 1], [spec(3, 4), spec(3, 1), 1],
  ];
  for (const [from, to, min] of changes) {
    const plan = planRollout(from, to);
    assert.deepEqual(plan.blockers, []);
    let down = "";
    for (const s of plan.steps) {
      if (s.kind === "apply") {
        const serving = s.nodes.filter((n) => n.group === "web" && !n.detached).length;
        assert.ok(serving >= Math.min(min, to.pools[0]!.count), `${s.title}: ${serving}`);
        if (/^Resize/.test(s.title)) assert.ok(s.nodes.some((n) => n.detached && s.title.includes(n.name)), s.title);
      }
      if (s.kind === "drain") down = s.node;
    }
    assert.ok(down);
    const last = plan.steps.at(-1)!;
    assert.ok(last.kind === "apply" && last.nodes.every((n) => !n.detached));
  }
});

test("a rollout that moves no node says what else it changes", () => {
  const note = (to: Spec) => planRollout(spec(1, 2), to).notes.join(" ");
  assert.match(note(spec(1, 2, "small", 'inbound: [{ port: 30306, from: ["198.51.100.4/32"] }]')), /only applies the changes to 'inbound'\./);
  assert.match(note(spec(1, 2)), /nothing differs/);
});

test("pools without a load balancer need no extra steps", () => {
  const plain = (size: string) => parseSpec(`name: demo\nprovider: hetzner\nregion: nbg1\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: {}\npools: [{ name: web, count: 2, size: ${size} }]`);
  assert.ok(!planRollout(plain("small"), plain("medium")).steps.some((s) => s.kind === "settle" || (s.kind === "apply" && s.nodes.some((n) => n.detached))));
});

test("a detached node leaves the load balancer of every provider but keeps its machine", () => {
  for (const [provider, region] of [["hetzner", "nbg1"], ["vultr", "ewr"], ["digitalocean", "nyc3"], ["gcp", "us-central1"]] as const) {
    const s = { ...spec(3, 2), provider, region };
    const nodes = expandNodes(s).map((n) => (n.key === "web_1" ? { ...n, detached: true } : n));
    const members = (tf: any) => {
      const r = tf.resource;
      return JSON.stringify([
        r.digitalocean_loadbalancer?.lb_web.droplet_ids, r.vultr_load_balancer?.lb_web.attached_instances,
        r.google_compute_instance_group?.lb_web.instances, Object.keys(r.hcloud_load_balancer_target ?? {}),
      ]);
    };
    assert.ok(members(compile(s)).includes("web_1"), provider);
    assert.ok(!members(compile(s, nodes)).includes("web_1"), provider);
    assert.ok(members(compile(s, nodes)).includes("web_2"), provider);
    const machines = (compile(s, nodes) as any).resource;
    assert.ok((machines.hcloud_server ?? machines.vultr_instance ?? machines.digitalocean_droplet ?? machines.google_compute_instance).web_1, provider);
  }
});

test("a Vultr load balancer lists its servers sorted, as Vultr answers them, so a plan after apply is clean", () => {
  const s = { ...spec(3, 2), provider: "vultr" as const, region: "ewr" };
  const lb = (compile(s) as any).resource.vultr_load_balancer.lb_web.attached_instances;
  assert.match(lb, /^\$\{sort\(\[vultr_instance\.web_1\.id, vultr_instance\.web_2\.id\]\)\}$/);
});

test("growing and resizing together needs no temporary node", () => {
  const plan = planRollout(spec(3, 2), spec(3, 3, "medium"));
  assert.deepEqual(brief(plan.steps).slice(0, 3), ["apply[ssm]", "waitReady:web-3", "drain:web-1"]);
  assert.ok(!plan.steps.some((s) => s.kind === "forget"));
  assert.ok(minCapacity(plan.steps, 2) >= 2);
});

test("removing a pool drains its nodes first and keeps it in the layout until then", () => {
  const without = parseSpec('name: demo\nprovider: hetzner\nregion: nbg1\nadminCidrs: ["203.0.113.7/32"]\ncontrolPlane: { count: 3 }');
  const plan = planRollout(spec(3, 2), without);
  assert.deepEqual(brief(plan.steps), ["drain:web-2", "drain:web-1", "apply[]", "forget:web-1", "forget:web-2", "apply[]"]);
});

test("refuses changes that cannot be made online", () => {
  const block = (a: Spec, b: Spec, opts = {}) => planRollout(a, b, opts).blockers.join(" ");
  assert.match(block(spec(1, 2), spec(3, 2)), /etcd membership/);
  assert.match(block(spec(1, 2), scale(spec(1, 2), { target: "controlPlane", size: "medium" }).spec), /single node.*API offline/);
  assert.equal(block(spec(1, 2), scale(spec(1, 2), { target: "controlPlane", size: "medium" }).spec, { allowControlPlaneOutage: true }), "");
  assert.match(block(spec(3, 2), { ...spec(3, 2), region: "hel1" }), /another provider or region/);
  assert.match(block(spec(3, 2), { ...spec(3, 2), provider: "vultr", region: "ewr" }), /Create a new cluster there/);
  assert.match(block(spec(3, 2), spec(3, 2, "small", "talosVersion: v1.14.6")), /version changes/);
  assert.match(formatRollout(planRollout(spec(1, 2), spec(3, 2))), /cannot be made online/);
});

test("resizing down is refused before any step where the provider cannot do it", () => {
  const on = (provider: string, region: string, size: string) => ({ ...spec(3, 2, size), provider, region }) as Spec;
  const vultr = planRollout(on("vultr", "ewr", "medium"), on("vultr", "ewr", "small"));
  assert.match(vultr.blockers.join(" "), /pool web: .*only resizes up/);
  assert.deepEqual(vultr.steps, []);
  assert.deepEqual(planRollout(on("vultr", "ewr", "small"), on("vultr", "ewr", "medium")).blockers, []);
  const hetzner = planRollout(spec(3, 2, "medium"), spec(3, 2, "small"));
  assert.deepEqual(hetzner.blockers, []);
  assert.match(hetzner.notes.join(" "), /size it was created with.*stops there/);
  assert.doesNotMatch(planRollout(spec(3, 2, "small"), spec(3, 2, "medium")).notes.join(" "), /created with/);
  const gcp = planRollout(on("gcp", "us-central1", "medium"), on("gcp", "us-central1", "small"));
  assert.deepEqual(gcp.blockers, []);
  assert.doesNotMatch(gcp.notes.join(" "), /created with/);
});

test("a highly available control plane is resized one node at a time", () => {
  const target = scale(spec(3, 2), { target: "controlPlane", size: "medium" }).spec;
  const plan = planRollout(spec(3, 2), target);
  assert.deepEqual(plan.blockers, []);
  const cpSteps = plan.steps.filter((s) => s.kind !== "apply" && s.kind !== "settle").map((s) => (s.kind === "waitEtcd" ? `etcd:${s.nodes.length}` : `${s.kind}:${(s as { node: string }).node}`));
  assert.deepEqual(cpSteps.slice(0, 8), ["etcd:3", "drain:demo-cp-1", "waitReady:demo-cp-1", "uncordon:demo-cp-1", "etcd:3", "drain:demo-cp-2", "waitReady:demo-cp-2", "uncordon:demo-cp-2"]);
  assert.equal(cpSteps.at(-1), "etcd:3", "also checked after the last node");
  const all = brief(plan.steps);
  const back = all.indexOf("waitEtcd", all.indexOf("uncordon:cp-1"));
  assert.ok(back > 0 && !all[back + 1]!.includes("-cp-1"), "returned to the API load balancer only after etcd answers");
  assert.ok(all.slice(all.indexOf("drain:cp-1"), all.indexOf("waitReady:cp-1")).some((x) => x.endsWith("-cp-1")));
});

// ---- Execution with fake OpenTofu and kubectl --------------------------------

interface FakeOptions {
  singleReplica?: boolean;
  /** The database of each instance that is running. */
  databases?: string[];
  addons?: boolean;
  /** OpenTofu reports this machine as destroyed on every plan. */
  destroys?: { type: string; name: string };
  neverReady?: string;
  /** The disks of a drained node stay attached for this many checks. */
  attached?: number;
  /** etcd stops answering on this node once a control plane node has been drained, for this many checks. */
  etcdDown?: { ip: string; checks: number };
  /** The machines already have the size asked for (a rollout run again after one cut short): nothing changes or reboots. */
  alreadySized?: boolean;
}

function fakeRunner(opts: FakeOptions = {}) {
  const calls: string[] = [];
  const boots = new Map<string, number>();
  let drained: string | undefined;
  const runner: Runner = {
    async tofu(args) {
      calls.push(`tofu ${args[0]}`);
      if (args[0] === "show") {
        const d = opts.destroys;
        const changes = d ? [{ address: `${d.type}.${d.name}`, type: d.type, name: d.name, change: { actions: ["delete", "create"] } }] : [];
        // The resize of the drained node, as OpenTofu shows it.
        if (drained && !opts.alreadySized) {
          const key = drained.replace(/^demo-/, "").replace(/-(\d+)$/, "_$1");
          changes.push({ address: `hcloud_server.${key}`, type: "hcloud_server", name: key, change: { actions: ["update"] } });
        }
        return JSON.stringify({ resource_changes: changes });
      }
      // Applying right after a drain is the resize: the node reboots.
      if (args[0] === "output") {
        const nodes = Object.fromEntries([1, 2, 3].map((i) => [`demo-cp-${i}`, `192.0.2.${i}`]));
        return JSON.stringify({ nodes: { value: nodes }, api_endpoint: { value: "https://198.51.100.1:6443" } });
      }
      if (args[0] === "apply" && drained && !opts.alreadySized) boots.set(drained, (boots.get(drained) ?? 0) + 1);
      return "";
    },
    async kubectl(args) {
      calls.push(`kubectl ${args.slice(0, 3).join(" ")}`);
      if (args.includes("--raw=/readyz/etcd")) {
        const down = opts.etcdDown;
        if (down && args[0]!.includes(down.ip) && boots.size > 0 && down.checks-- > 0) throw new Error("etcd not ready");
        return "ok";
      }
      if (args[0] === "get" && args[1] === "volumeattachments") {
        const other = { spec: { nodeName: "demo-cp-9", source: { persistentVolumeName: "pvc-other" } } };
        const items = (opts.attached ?? 0) > 0 ? [other, { spec: { nodeName: drained, source: { persistentVolumeName: "pvc-1" } } }] : [other];
        if (opts.attached) opts.attached--;
        return JSON.stringify({ items });
      }
      if (args[0] === "get" && args[1] === "pods") return JSON.stringify({ items: opts.databases?.map((cluster) => ({ metadata: { namespace: "databases", labels: { "cnpg.io/cluster": cluster } } })) ?? [] });
      if (args[0] === "get" && args[1] === "node") {
        const node = args[2]!;
        return JSON.stringify({ status: { conditions: [{ type: "Ready", status: node === opts.neverReady ? "False" : "True" }], nodeInfo: { bootID: `boot-${boots.get(node) ?? 0}` } } });
      }
      if (args[0] === "get") {
        if (opts.addons) {
          const items = ADDON_DEPLOYMENTS.map((id) => ({ kind: "Deployment", metadata: { namespace: id.split("/")[0], name: id.split("/")[1] }, spec: { replicas: 1 } }));
          return JSON.stringify({ items });
        }
        return JSON.stringify({ items: opts.singleReplica ? [{ kind: "Deployment", metadata: { namespace: "shop", name: "api" }, spec: { replicas: 1 } }] : [] });
      }
      if (args[0] === "drain") drained = args[1];
      if (args[0] === "uncordon") drained = undefined;
      return "";
    },
    sleep: async () => {},
    log: () => {},
  };
  return { runner, calls };
}

const tmp = () => tempDir("stardust-rollout-");

test("runs the steps in order and records the new spec", async () => {
  const target = spec(3, 2, "medium");
  const plan = planRollout(spec(3, 2), target);
  const { runner, calls } = fakeRunner();
  const dir = tmp();
  await runRollout(plan, target, dir, runner);
  const order = calls.filter((c) => /drain|uncordon|tofu apply|delete node/.test(c));
  assert.deepEqual(order.slice(0, 7), ["tofu apply", "kubectl drain demo-web-1 --ignore-daemonsets", "tofu apply", "tofu apply", "kubectl uncordon demo-web-1", "tofu apply", "kubectl drain demo-web-2 --ignore-daemonsets"]);
  assert.ok(calls.indexOf("kubectl delete node demo-web-3") > calls.lastIndexOf("kubectl drain demo-web-3 --ignore-daemonsets"));
  assert.equal((await engine.loadApplied(dir))?.pools[0]?.size, "medium");
});

test("a machine that already has the size is not waited on to reboot (a rollout run again after one cut short)", async () => {
  const target = spec(3, 2, "medium");
  const { runner, calls } = fakeRunner({ alreadySized: true });
  await runRollout(planRollout(spec(3, 2), target), target, tmp(), runner, { readyTimeoutMs: 20 });
  assert.ok(calls.includes("kubectl uncordon demo-web-1"), "it went on instead of waiting for a reboot that never comes");
});

test("a resized machine is still waited on until it comes back from its reboot", async () => {
  const target = spec(3, 2, "medium");
  const { runner } = fakeRunner({ neverReady: "demo-web-1" });
  await assert.rejects(runRollout(planRollout(spec(3, 2), target), target, tmp(), runner, { readyTimeoutMs: 20 }), /demo-web-1 did not become Ready in time/);
});

const bigControlPlane = () => {
  const target = spec(3, 2);
  target.controlPlane.size = "medium";
  return target;
};

test("takes the next control plane node down only once etcd answers on all of them", async () => {
  const target = bigControlPlane();
  const { runner, calls } = fakeRunner({ etcdDown: { ip: "192.0.2.1", checks: 2 } });
  await runRollout(planRollout(spec(3, 2), target), target, tmp(), runner);
  const first = calls.findIndex((c) => c.startsWith("kubectl drain demo-cp-1"));
  const second = calls.findIndex((c) => c.startsWith("kubectl drain demo-cp-2"));
  const asked = calls.slice(first, second).filter((c) => c.includes("--server=https://192.0.2.1:6443 --tls-server-name=198.51.100.1"));
  assert.equal(asked.length, 3, "two failed checks and the good one");
});

test("stops before the next control plane node when etcd does not come back", async () => {
  const target = bigControlPlane();
  const { runner, calls } = fakeRunner({ etcdDown: { ip: "192.0.2.1", checks: Infinity } });
  await assert.rejects(runRollout(planRollout(spec(3, 2), target), target, tmp(), runner, { readyTimeoutMs: 20 }), /etcd did not answer in time on demo-cp-1/);
  assert.ok(calls.some((c) => c.startsWith("kubectl drain demo-cp-1")));
  assert.ok(!calls.some((c) => c.startsWith("kubectl drain demo-cp-2")));
});

test("stardust's own single-replica add-ons do not block a rollout", async () => {
  const target = spec(3, 2, "medium");
  const { runner, calls } = fakeRunner({ addons: true });
  await runRollout(planRollout(spec(3, 2), target), target, tmp(), runner);
  assert.ok(calls.some((c) => c.startsWith("kubectl drain")));
});

test("stops before changing anything when a workload has a single replica", async () => {
  const target = spec(3, 2, "medium");
  const { runner, calls } = fakeRunner({ singleReplica: true });
  const dir = tmp();
  await assert.rejects(runRollout(planRollout(spec(3, 2), target), target, dir, runner), /Deployment shop\/api[\s\S]*Nothing was changed/);
  assert.ok(!calls.some((c) => c.startsWith("tofu") || c.startsWith("kubectl drain")));
  assert.equal(await engine.loadApplied(dir), undefined);

  const allowed = fakeRunner({ singleReplica: true });
  await runRollout(planRollout(spec(3, 2), target), target, tmp(), allowed.runner, { allowDisruption: true });
});

test("stops if OpenTofu would destroy a machine the step does not expect", async () => {
  const target = spec(3, 2, "medium");
  const { runner, calls } = fakeRunner({ destroys: { type: "hcloud_server", name: "web_1" } });
  await assert.rejects(runRollout(planRollout(spec(3, 2), target), target, tmp(), runner), (err: Error) => err instanceof RolloutError && /would destroy hcloud_server\.web_1/.test(err.message));
  assert.ok(!calls.includes("tofu apply"));
});

test("stops when a resized node does not come back", async () => {
  const target = spec(3, 2, "medium");
  const { runner, calls } = fakeRunner({ neverReady: "demo-web-1" });
  await assert.rejects(runRollout(planRollout(spec(3, 2), target), target, tmp(), runner, { readyTimeoutMs: 0 }), /demo-web-1 did not become Ready/);
  assert.ok(!calls.includes("kubectl drain demo-web-2 --ignore-daemonsets"), "the next node is not touched");
});

test("refuses to run a blocked rollout", async () => {
  const { runner } = fakeRunner();
  await assert.rejects(runRollout(planRollout(spec(1, 2), spec(3, 2)), spec(3, 2), tmp(), runner), /Rollout refused/);
});

const tofuBin = process.env.STARDUST_TOFU ?? "tofu";
let hasTofu = true;
try {
  execFileSync(tofuBin, ["version"], { stdio: "ignore" });
} catch {
  hasTofu = false;
}
test("an intermediate layout with mixed sizes passes tofu validate", { skip: !hasTofu && "OpenTofu not installed" }, async () => {
  const plan = planRollout(spec(3, 2), spec(3, 2, "large"));
  const mixed = plan.steps.find((s) => s.kind === "apply" && s.title.startsWith("Resize demo-web-1"));
  assert.ok(mixed?.kind === "apply");
  const dir = tmp();
  await engine.write(mixed.spec, dir, mixed.nodes);
  await engine.tofu(dir, ["init", "-input=false", "-no-color"]);
  await engine.tofu(dir, ["validate", "-no-color"]);
});

test("a machine is not changed until the disks of its node are released", async () => {
  const target = spec(3, 2, "medium");
  const plan = planRollout(spec(3, 2), target);
  const { runner, calls } = fakeRunner({ attached: 3 });
  await runRollout(plan, target, tmp(), runner);
  const after = calls.slice(calls.findIndex((c) => c.startsWith("kubectl drain")) + 1);
  assert.deepEqual(after.slice(0, 5).map((c) => c.split(" ").slice(0, 3).join(" ")), [...Array(4).fill("kubectl get volumeattachments"), "tofu plan"]);

  const stuck = fakeRunner({ attached: 999 });
  await assert.rejects(runRollout(plan, target, tmp(), stuck.runner, { detachTimeoutMs: 0 }), /pvc-1 on demo-web-1.*uncordon/);
  assert.ok(!stuck.calls.slice(stuck.calls.findIndex((c) => c.startsWith("kubectl drain"))).some((c) => c.startsWith("tofu")));

  const blind = fakeRunner();
  const kubectl = blind.runner.kubectl;
  blind.runner.kubectl = async (args) => { if (args[1] === "volumeattachments") throw new Error("forbidden"); return kubectl(args); };
  await assert.rejects(runRollout(plan, target, tmp(), blind.runner, { detachTimeoutMs: 0 }), /could not be listed \(forbidden\)/);
});

test("a database with one instance would be offline while its node is drained; one with two would not", async () => {
  const target = spec(3, 2, "medium");
  const alone = fakeRunner({ databases: ["shop", "blog", "blog"] });
  await assert.rejects(runRollout(planRollout(spec(3, 2), target), target, tmp(), alone.runner), (err: Error) => /databases\/shop/.test(err.message) && !/blog/.test(err.message));
  assert.ok(!alone.calls.some((c) => c.startsWith("tofu")));
});
