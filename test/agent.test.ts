import assert from "node:assert/strict";
import { test } from "node:test";
import * as grpc from "@grpc/grpc-js";
import { Autoscaler, createServer, listen, loadService, type AgentDeps } from "../src/agent.js";
import { parseSpec, type Node, type Spec } from "../src/spec.js";

const spec = (extra = "") =>
  parseSpec(`
name: demo
provider: hetzner
region: nbg1
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools:
  - { name: web, count: 2, autoscale: { min: 2, max: 5 } }
  - { name: fixed, count: 1 }
${extra}`);

interface Fake {
  deps: AgentDeps;
  applies: { nodes: string[]; removes: string[]; detached?: string[] }[];
  forgotten: string[];
  /** Makes the next apply fail. */
  failNext: number;
  /** Holds applies until released, to observe nodes that are still being created. */
  gate?: Promise<void>;
}

function fake(members: Record<string, number[]> = {}, current: () => Spec = () => spec()): Fake {
  const f: Fake = {
    applies: [], forgotten: [], failNext: 0,
    deps: {
      loadSpec: async () => current(),
      loadMembers: async () => members,
      apply: async (_spec, nodes: Node[], removes) => {
        if (f.gate) await f.gate;
        if (f.failNext > 0) {
          f.failNext--;
          throw new Error("provider said no");
        }
        const detached = nodes.filter((n) => n.detached).map((n) => n.name);
        f.applies.push({ nodes: nodes.filter((n) => n.group === "web").map((n) => n.name), removes, ...(detached.length ? { detached } : {}) });
      },
      forgetNode: async (name) => void f.forgotten.push(name),
      log: () => {},
      attachedVolumes: async () => [],
      volumePollMs: 0,
      retryDelayMs: 0,
      detachDelayMs: 0,
    },
  };
  return f;
}

/** A real gRPC client against the agent, as Cluster Autoscaler would connect. */
async function connect(agent: Autoscaler) {
  const server = createServer(agent);
  const port = await listen(server, "127.0.0.1:0");
  const Client = grpc.makeGenericClientConstructor(loadService(), "CloudProvider");
  const client = new Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure()) as unknown as Record<string, Function>;
  const call = (method: string, request: object = {}) =>
    new Promise<any>((resolve, reject) => client[method]!(request, (err: grpc.ServiceError | null, res: unknown) => (err ? reject(err) : resolve(res))));
  return { call, close: () => { (client as any).close(); server.forceShutdown(); } };
}

test("reports only autoscaled pools, with their bounds and nodes", async () => {
  const f = fake();
  const agent = new Autoscaler(f.deps);
  await agent.start();
  const { call, close } = await connect(agent);
  try {
    assert.deepEqual((await call("NodeGroups")).nodeGroups.map((g: any) => [g.id, g.minSize, g.maxSize]), [["web", 2, 5]]);
    assert.equal((await call("NodeGroupForNode", { node: { name: "demo-web-2" } })).nodeGroup.id, "web");
    assert.equal((await call("NodeGroupForNode", { node: { name: "demo-fixed-1" } })).nodeGroup.id, "", "fixed pools are left alone");
    assert.equal((await call("NodeGroupForNode", { node: { name: "demo-cp-1" } })).nodeGroup.id, "");
    assert.equal((await call("NodeGroupForNode", { node: { name: "stardust://demo/demo-web-2" } })).nodeGroup.id, "web", "a node not registered yet goes by its provider id");
    assert.equal((await call("NodeGroupTargetSize", { id: "web" })).targetSize, 2);
    assert.deepEqual((await call("NodeGroupNodes", { id: "web" })).instances, [
      { id: "stardust://demo/demo-web-1", status: { instanceState: "instanceRunning", errorInfo: null } },
      { id: "stardust://demo/demo-web-2", status: { instanceState: "instanceRunning", errorInfo: null } },
    ]);
    await assert.rejects(call("NodeGroupTargetSize", { id: "fixed" }), (err: grpc.ServiceError) => err.code === grpc.status.NOT_FOUND);
    await assert.rejects(call("NodeGroupTemplateNodeInfo", { id: "web" }), (err: grpc.ServiceError) => err.code === grpc.status.UNIMPLEMENTED);
    assert.deepEqual(await call("Refresh"), {});
  } finally {
    close();
  }
});

test("scale up creates new nodes and shows them as creating until they exist", async () => {
  const f = fake();
  let release!: () => void;
  f.gate = new Promise((resolve) => (release = resolve));
  const agent = new Autoscaler(f.deps);
  await agent.start();
  const { call, close } = await connect(agent);
  try {
    await call("NodeGroupIncreaseSize", { id: "web", delta: 2 });
    assert.equal((await call("NodeGroupTargetSize", { id: "web" })).targetSize, 4, "the target grows at once");
    const states = (await call("NodeGroupNodes", { id: "web" })).instances.map((i: any) => i.status.instanceState);
    assert.deepEqual(states, ["instanceRunning", "instanceRunning", "instanceCreating", "instanceCreating"]);
    release();
    await agent.idle();
    assert.deepEqual(f.applies, [{ nodes: ["demo-web-1", "demo-web-2", "demo-web-3", "demo-web-4"], removes: [] }]);
    assert.ok((await call("NodeGroupNodes", { id: "web" })).instances.every((i: any) => i.status.instanceState === "instanceRunning"));
    await assert.rejects(call("NodeGroupIncreaseSize", { id: "web", delta: 2 }), (err: grpc.ServiceError) => err.code === grpc.status.OUT_OF_RANGE, "never beyond max");
  } finally {
    close();
  }
});

test("scale down deletes exactly the nodes asked for and keeps the numbering of the rest", async () => {
  const f = fake({ web: [1, 2, 3, 4] });
  const agent = new Autoscaler(f.deps);
  await agent.start();
  const { call, close } = await connect(agent);
  try {
    await call("NodeGroupDeleteNodes", { id: "web", nodes: [{ name: "demo-web-2" }] });
    await agent.idle();
    assert.deepEqual(f.applies, [{ nodes: ["demo-web-1", "demo-web-3", "demo-web-4"], removes: ["web_2"] }]);
    assert.deepEqual(f.forgotten, ["demo-web-2"]);
    await call("NodeGroupIncreaseSize", { id: "web", delta: 1 });
    await agent.idle();
    assert.deepEqual(f.applies[1]!.nodes, ["demo-web-1", "demo-web-3", "demo-web-4", "demo-web-5"], "a new node gets a new number");
    await assert.rejects(call("NodeGroupDeleteNodes", { id: "web", nodes: [{ name: "demo-fixed-1" }] }), (err: grpc.ServiceError) => err.code === grpc.status.NOT_FOUND);
  } finally {
    close();
  }
});

test("cancels nodes that were requested but not created yet", async () => {
  const f = fake();
  let release!: () => void;
  f.gate = new Promise((resolve) => (release = resolve));
  const agent = new Autoscaler(f.deps);
  await agent.start();
  agent.increase("web", 2);
  agent.decreaseTarget("web", -1);
  assert.equal(agent.targetSize("web"), 3);
  assert.throws(() => agent.decreaseTarget("web", -5), /still being created/);
  release();
  await agent.idle();
  assert.deepEqual(f.applies.at(-1)!.nodes, ["demo-web-1", "demo-web-2", "demo-web-3"]);
});

test("a failed apply is retried and requests made meanwhile are folded in", async () => {
  const f = fake();
  f.failNext = 2;
  const agent = new Autoscaler(f.deps);
  await agent.start();
  agent.increase("web", 1);
  agent.increase("web", 1);
  await agent.idle();
  assert.deepEqual(f.applies, [{ nodes: ["demo-web-1", "demo-web-2", "demo-web-3", "demo-web-4"], removes: [] }]);
});

const balanced = () =>
  parseSpec(`
name: demo
provider: digitalocean
region: nyc3
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
providers: { digitalocean: { sshKeys: ["1"] } }
pools:
  - { name: web, count: 2, autoscale: { min: 2, max: 5 }, loadBalancer: { ports: [{ listen: 443, target: 30443 }] } }`);

test("scale down takes nodes out of the load balancer before deleting them", async () => {
  const f = fake({ web: [1, 2, 3, 4] }, balanced);
  const agent = new Autoscaler(f.deps);
  await agent.start();
  agent.deleteNodes("web", ["demo-web-2"]);
  await agent.idle();
  assert.deepEqual(f.applies, [
    { nodes: ["demo-web-1", "demo-web-2", "demo-web-3", "demo-web-4"], removes: [], detached: ["demo-web-2"] },
    { nodes: ["demo-web-1", "demo-web-3", "demo-web-4"], removes: ["web_2"] },
  ]);
  assert.deepEqual(f.forgotten, ["demo-web-2"]);
});

test("scale down is repeated safely when taking the node out fails", async () => {
  const f = fake({ web: [1, 2, 3] }, balanced);
  f.failNext = 1;
  const agent = new Autoscaler(f.deps);
  await agent.start();
  agent.deleteNodes("web", ["demo-web-3"]);
  await agent.idle();
  assert.deepEqual(f.applies.map((a) => a.removes), [[], ["web_3"]]);
  assert.deepEqual(f.applies[0]!.detached, ["demo-web-3"]);
});

test("a node left behind by a failed apply can be cancelled and deleted", async () => {
  for (const current of [() => spec(), balanced]) {
    const f = fake({ web: [1, 2] }, current);
    const agent = new Autoscaler(f.deps);
    await agent.start();
    const apply = f.deps.apply;
    let failed = false;
    f.deps.apply = async (...args) => {
      if (!failed) {
        failed = true;
        await new Promise((resolve) => setImmediate(resolve)); // requests arrive while the apply runs
        agent.decreaseTarget("web", -1);
        throw new Error("created the machine, then failed");
      }
      return apply(...args);
    };
    agent.increase("web", 1);
    await agent.idle();
    assert.deepEqual(f.applies, [{ nodes: ["demo-web-1", "demo-web-2"], removes: ["web_3"] }]);
    assert.deepEqual(agent.instances("web").map((i) => i.state), ["instanceRunning", "instanceRunning"]);
  }
});

test("picks up new bounds from a changed spec on refresh", async () => {
  let current = spec();
  const f = fake({}, () => current);
  const agent = new Autoscaler(f.deps);
  await agent.start();
  current = parseSpec(`
name: demo
provider: hetzner
region: nbg1
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools:
  - { name: web, count: 2, autoscale: { min: 2, max: 9 } }`);
  await agent.refresh();
  assert.equal(agent.groups()[0]!.maxSize, 9);
});

test("stopping lets the apply in flight finish and starts no other", async () => {
  const f = fake();
  let release!: () => void;
  f.gate = new Promise((resolve) => (release = resolve));
  const agent = new Autoscaler(f.deps);
  await agent.start();
  agent.increase("web", 1);
  const stopped = agent.stop();
  agent.increase("web", 1);
  release();
  await stopped;
  assert.equal(f.applies.length, 1);
});

test("nodes are deleted once their disks are released, and nodes added do not wait", async () => {
  const f = fake({ web: [1, 2, 3, 4] });
  let checks = 0;
  f.deps.attachedVolumes = async (names) => {
    assert.deepEqual(names, ["demo-web-2"]);
    assert.ok(!f.applies.some((a) => a.removes.length), "not deleted yet");
    if (++checks === 2) throw new Error("HTTP 500");
    return checks < 4 ? ["pvc-1 on demo-web-2"] : [];
  };
  const agent = new Autoscaler(f.deps);
  await agent.start();
  agent.deleteNodes("web", ["demo-web-2"]);
  await agent.idle();
  assert.equal(checks, 4);
  assert.deepEqual(f.applies.at(-1)!.removes, ["web_2"]);
  agent.increase("web", 1);
  await agent.idle();
  assert.equal(checks, 4);
});

test("a dead node whose disks are never released is deleted after a while", async () => {
  const f = fake({ web: [1, 2, 3] });
  const logs: string[] = [];
  const agent = new Autoscaler({ ...f.deps, attachedVolumes: async () => ["pvc-1 on demo-web-3"], volumeTimeoutMs: 0, log: (m) => void logs.push(m) });
  await agent.start();
  agent.deleteNodes("web", ["demo-web-3"]);
  await agent.idle();
  assert.deepEqual(f.applies.at(-1)!.removes, ["web_3"]);
  assert.ok(logs.some((l) => /not released.*pvc-1/.test(l)));
});

test("a failed apply is logged by the line that says why, not by its empty first line", async () => {
  const { failureLine } = await import("../src/agent.js");
  const tofu = "tofu apply failed:\n\nError: Error creating droplet: POST https://api.digitalocean.com/v2/droplets: 403 You are missing the required permission tag:create.\n\n  with digitalocean_droplet.web_2,";
  assert.match(failureLine(tofu), /^Error: Error creating droplet: .*tag:create/);
  assert.equal(failureLine("connection refused"), "connection refused");
});

test("a node that never registered is deleted by its provider id, the only name Cluster Autoscaler has for it", async () => {
  const f = fake({ web: [1, 2, 3] });
  const agent = new Autoscaler(f.deps);
  await agent.start();
  agent.deleteNodes("web", ["stardust://demo/demo-web-3"]);
  await agent.idle();
  assert.deepEqual(f.applies.at(-1)!.nodes, ["demo-web-1", "demo-web-2"]);
  assert.throws(() => agent.deleteNodes("web", ["stardust://other/demo-web-1"]), /does not belong/);
});
