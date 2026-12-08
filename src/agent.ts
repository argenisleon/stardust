import path from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { DETACH_SECONDS } from "./catalog.js";
import { expandLbs, expandNodes, makeNode, providerId, type Members, type Node, type Spec } from "./spec.js";

/**
 * The stardust side of Cluster Autoscaler's external gRPC cloud provider.
 *
 * Cluster Autoscaler decides when a pool needs more or fewer nodes; this
 * keeps the list of nodes each autoscaled pool should have and makes the
 * cloud match it. The same code serves every provider stardust supports,
 * because creating and deleting machines goes through the stardust engine.
 */

export interface AgentDeps {
  loadSpec(): Promise<Spec>;
  /** Nodes that exist in each autoscaled pool when the agent starts. */
  loadMembers(spec: Spec): Promise<Members>;
  /** Makes the cloud match this node list; `removes` are the node keys it may delete. */
  apply(spec: Spec, nodes: Node[], removes: string[]): Promise<void>;
  /** Removes the Kubernetes Node object of a deleted machine. */
  forgetNode(name: string): Promise<void>;
  /** Disks still attached to these nodes. */
  attachedVolumes(names: string[]): Promise<string[]>;
  log(message: string): void;
  /** How long to wait for the disks of nodes being removed, and how often to look. */
  volumeTimeoutMs?: number;
  volumePollMs?: number;
  /** Wait before retrying a failed apply. */
  retryDelayMs?: number;
  /** Wait between taking nodes out of their load balancer and deleting them. */
  detachDelayMs?: number;
}

export class AgentError extends Error {
  constructor(public code: "NOT_FOUND" | "OUT_OF_RANGE" | "INVALID_ARGUMENT", message: string) {
    super(message);
  }
}

export type InstanceState = "instanceRunning" | "instanceCreating" | "instanceDeleting";

/**
 * The line that says why: OpenTofu puts it after "tofu apply failed:", as
 * "Error: ...", so the first line alone was empty in the agent's log.
 */
export function failureLine(message: string): string {
  const lines = message.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => l.startsWith("Error:")) ?? lines.find((l) => !l.endsWith(":")) ?? lines[0] ?? message;
}

export class Autoscaler {
  private spec!: Spec;
  /** Nodes each pool should have. */
  private desired = new Map<string, Set<number>>();
  /** Nodes each pool had after the last successful apply. */
  private applied = new Map<string, Set<number>>();
  /** Nodes a failed apply may have created. */
  private attempted = new Map<string, Set<number>>();
  private dirty = false;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(private deps: AgentDeps) {}

  async start(): Promise<void> {
    this.spec = await this.deps.loadSpec();
    const members = await this.deps.loadMembers(this.spec);
    for (const pool of this.pools()) {
      const indices = members[pool.name] ?? Array.from({ length: pool.count }, (_, k) => k + 1);
      this.desired.set(pool.name, new Set(indices));
      this.applied.set(pool.name, new Set(indices));
    }
  }

  /** Picks up changes to the pool bounds made by a new spec. */
  async refresh(): Promise<void> {
    this.spec = await this.deps.loadSpec();
    for (const pool of this.pools()) {
      if (!this.desired.has(pool.name)) {
        const members = (await this.deps.loadMembers(this.spec))[pool.name] ?? Array.from({ length: pool.count }, (_, k) => k + 1);
        this.desired.set(pool.name, new Set(members));
        this.applied.set(pool.name, new Set(members));
      }
    }
  }

  private pools() {
    return this.spec.pools.filter((p) => p.autoscale);
  }

  private pool(id: string) {
    const pool = this.pools().find((p) => p.name === id);
    if (!pool) throw new AgentError("NOT_FOUND", `There is no autoscaled pool '${id}'.`);
    return pool;
  }

  private nodeName(pool: string, index: number): string {
    return makeNode(this.spec.name, pool, this.spec, index, "small").name;
  }

  groups(): { id: string; minSize: number; maxSize: number; debug: string }[] {
    return this.pools().map((p) => ({ id: p.name, minSize: p.autoscale!.min, maxSize: p.autoscale!.max, debug: `stardust pool ${p.name} (${p.size})` }));
  }

  /**
   * The autoscaled pool a Kubernetes node belongs to, if any. A node still being created has no Node object:
   * Cluster Autoscaler names it by its provider id, and without this match it logged "Nodegroup is nil" (seen on 2026-12-07).
   */
  groupForNode(name: string): string | undefined {
    for (const pool of this.pools()) {
      for (const index of this.all(pool.name)) {
        const node = this.nodeName(pool.name, index);
        if (node === name || providerId(this.spec.name, node) === name) return pool.name;
      }
    }
    return undefined;
  }

  private all(pool: string): number[] {
    return [...new Set([...(this.desired.get(pool) ?? []), ...(this.applied.get(pool) ?? [])])].sort((a, b) => a - b);
  }

  targetSize(id: string): number {
    this.pool(id);
    return this.desired.get(id)!.size;
  }

  increase(id: string, delta: number): void {
    const pool = this.pool(id);
    const desired = this.desired.get(id)!;
    if (delta <= 0) throw new AgentError("INVALID_ARGUMENT", "The size increase must be positive.");
    if (desired.size + delta > pool.autoscale!.max) {
      throw new AgentError("OUT_OF_RANGE", `Pool '${id}' has ${desired.size} nodes and a maximum of ${pool.autoscale!.max}; cannot add ${delta}.`);
    }
    // Never reuse the number of a node that is still being deleted.
    let next = Math.max(0, ...this.all(id)) + 1;
    for (let k = 0; k < delta; k++) desired.add(next++);
    this.deps.log(`${id}: +${delta} → ${desired.size} nodes`);
    this.schedule();
  }

  deleteNodes(id: string, names: string[]): void {
    this.pool(id);
    const desired = this.desired.get(id)!;
    const indices = names.map((name) => {
      // A node that never registered has no Node object: Cluster Autoscaler names it by its provider id,
      // and without this match the machine stayed forever (seen on Vultr on 2026-12-07).
      const index = this.all(id).find((i) => this.nodeName(id, i) === name || providerId(this.spec.name, this.nodeName(id, i)) === name);
      if (index === undefined) throw new AgentError("NOT_FOUND", `Node '${name}' does not belong to pool '${id}'.`);
      return index;
    });
    for (const index of indices) desired.delete(index);
    this.deps.log(`${id}: removing ${names.join(", ")} → ${desired.size} nodes`);
    this.schedule();
  }

  /** Cancels nodes that were requested but do not exist yet. */
  decreaseTarget(id: string, delta: number): void {
    this.pool(id);
    const desired = this.desired.get(id)!;
    const applied = this.applied.get(id)!;
    const pending = [...desired].filter((i) => !applied.has(i)).sort((a, b) => b - a);
    const count = Math.abs(delta);
    if (count > pending.length) {
      throw new AgentError("INVALID_ARGUMENT", `Pool '${id}' has ${pending.length} node(s) still being created; cannot cancel ${count}.`);
    }
    for (const index of pending.slice(0, count)) desired.delete(index);
    this.schedule();
  }

  instances(id: string): { id: string; state: InstanceState }[] {
    this.pool(id);
    const desired = this.desired.get(id)!;
    const applied = this.applied.get(id)!;
    return this.all(id).map((index) => ({
      id: providerId(this.spec.name, this.nodeName(id, index)),
      state: desired.has(index) ? (applied.has(index) ? "instanceRunning" : "instanceCreating") : "instanceDeleting",
    }));
  }

  /** Applies are serialized; requests that arrive during one are folded into the next. */
  private schedule(): void {
    this.dirty = true;
    this.running ??= this.loop().finally(() => (this.running = undefined));
  }

  private async loop(): Promise<void> {
    while (this.dirty && !this.stopped) {
      this.dirty = false;
      const snapshot = new Map([...this.desired].map(([pool, set]) => [pool, new Set(set)]));
      const members: Members = Object.fromEntries([...snapshot].map(([pool, set]) => [pool, [...set]]));
      // A failed apply can leave machines behind, so nodes it was asked for count as existing.
      const existing = new Map([...snapshot.keys()].map((pool) => [pool, new Set([...(this.applied.get(pool) ?? []), ...(this.attempted.get(pool) ?? [])])]));
      const removed = [...existing].flatMap(([pool, set]) => [...set].filter((i) => !snapshot.get(pool)?.has(i)).map((i) => ({ pool, index: i })));
      for (const [pool, set] of snapshot) this.attempted.set(pool, new Set([...(this.attempted.get(pool) ?? []), ...set]));
      const keyOf = (r: { pool: string; index: number }) => makeNode(this.spec.name, r.pool, this.spec, r.index, "small").key;
      const balanced = new Set(expandLbs(this.spec).map((lb) => lb.group));
      // Only nodes that were in service: taking out one that may not exist would create it.
      const leaving = removed.filter((r) => balanced.has(r.pool) && this.applied.get(r.pool)?.has(r.index));
      try {
        if (leaving.length) {
          // Otherwise the load balancer keeps sending requests to machines that are gone.
          const out = new Set(leaving.map(keyOf));
          const still: Members = Object.fromEntries(
            [...this.applied].map(([pool, set]) => [pool, [...new Set([...set, ...(this.attempted.get(pool) ?? [])])].filter((i) => snapshot.get(pool)?.has(i) || leaving.some((r) => r.pool === pool && r.index === i))]),
          );
          const never = removed.filter((r) => !leaving.includes(r)).map(keyOf);
          await this.deps.apply(this.spec, expandNodes(this.spec, still).map((n) => (out.has(n.key) ? { ...n, detached: true } : n)), never);
          await new Promise((resolve) => setTimeout(resolve, this.deps.detachDelayMs ?? DETACH_SECONDS * 1000));
        }
        if (removed.length) await this.waitDetached(removed.map((r) => this.nodeName(r.pool, r.index)));
        await this.deps.apply(this.spec, expandNodes(this.spec, members), removed.map(keyOf));
      } catch (err) {
        this.deps.log(`apply failed, will retry: ${failureLine((err as Error).message)}`);
        await new Promise((resolve) => setTimeout(resolve, this.deps.retryDelayMs ?? 30_000));
        this.dirty = true;
        continue;
      }
      this.applied = snapshot;
      this.attempted.clear();
      for (const r of removed) {
        await this.deps.forgetNode(this.nodeName(r.pool, r.index)).catch((err: Error) => this.deps.log(`could not remove node object: ${err.message}`));
      }
    }
  }

  /**
   * Cluster Autoscaler has evicted the pods already, but their disks are
   * released a little later. There is a limit because a machine that died never
   * releases them, and deleting it is what frees them.
   */
  private async waitDetached(names: string[]): Promise<void> {
    const deadline = Date.now() + (this.deps.volumeTimeoutMs ?? 5 * 60_000);
    for (;;) {
      let problem: string;
      try {
        const attached = await this.deps.attachedVolumes(names);
        if (attached.length === 0) return;
        problem = attached.join(", ");
      } catch (err) {
        problem = `could not list disks: ${(err as Error).message.split("\n")[0]}`;
      }
      if (Date.now() >= deadline) {
        this.deps.log(`removing ${names.join(", ")} although disks were not released (${problem})`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, this.deps.volumePollMs ?? 5_000));
    }
  }

  /** Resolves when no apply is in flight. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** Lets the apply in flight finish and starts no new one. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }
}

// ---- gRPC ------------------------------------------------------------------

const PROTO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "proto", "externalgrpc.proto");
const SERVICE = "clusterautoscaler.cloudprovider.v1.externalgrpc.CloudProvider";

export function loadService(): grpc.ServiceDefinition {
  const pkg = protoLoader.loadSync(PROTO, { keepCase: true, defaults: true, enums: String });
  return pkg[SERVICE] as unknown as grpc.ServiceDefinition;
}

type Call = grpc.ServerUnaryCall<any, any>;
type Done = grpc.sendUnaryData<any>;

const STATUS = { NOT_FOUND: grpc.status.NOT_FOUND, OUT_OF_RANGE: grpc.status.OUT_OF_RANGE, INVALID_ARGUMENT: grpc.status.INVALID_ARGUMENT };

export function createServer(agent: Autoscaler): grpc.Server {
  /** Runs a handler and turns its errors into gRPC statuses. */
  const handle = (fn: (request: any) => unknown | Promise<unknown>) => (call: Call, done: Done) => {
    Promise.resolve()
      .then(() => fn(call.request))
      .then((response) => done(null, response ?? {}))
      .catch((err: Error) => done({ code: err instanceof AgentError ? STATUS[err.code] : grpc.status.INTERNAL, message: err.message }));
  };
  // Cluster Autoscaler treats UNIMPLEMENTED on these as "use your defaults".
  const optional = (_call: Call, done: Done) => done({ code: grpc.status.UNIMPLEMENTED, message: "not implemented by stardust" });
  const group = (id: string | undefined) => agent.groups().find((g) => g.id === id);

  const server = new grpc.Server();
  server.addService(loadService(), {
    NodeGroups: handle(() => ({ nodeGroups: agent.groups() })),
    // An empty id tells Cluster Autoscaler to leave the node alone.
    NodeGroupForNode: handle((r) => ({ nodeGroup: group(agent.groupForNode(r.node?.name ?? "")) ?? { id: "" } })),
    NodeGroupTargetSize: handle((r) => ({ targetSize: agent.targetSize(r.id) })),
    NodeGroupIncreaseSize: handle((r) => agent.increase(r.id, r.delta)),
    NodeGroupDeleteNodes: handle((r) => agent.deleteNodes(r.id, (r.nodes ?? []).map((n: { name?: string; providerID?: string }) => n.name || n.providerID || ""))),
    NodeGroupDecreaseTargetSize: handle((r) => agent.decreaseTarget(r.id, r.delta)),
    NodeGroupNodes: handle((r) => ({
      instances: agent.instances(r.id).map((i) => ({ id: i.id, status: { instanceState: i.state } })),
    })),
    Refresh: handle(() => agent.refresh()),
    Cleanup: handle(() => undefined),
    GPULabel: handle(() => ({ label: "stardust.dev/gpu" })),
    GetAvailableGPUTypes: handle(() => ({ gpuTypes: {} })),
    // Without a template, Cluster Autoscaler models new nodes on the pool's existing ones,
    // which is why an autoscaled pool keeps at least one node.
    NodeGroupTemplateNodeInfo: optional,
    NodeGroupGetOptions: optional,
    PricingNodePrice: optional,
    PricingPodPrice: optional,
  });
  return server;
}

export function listen(server: grpc.Server, address: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.bindAsync(address, grpc.ServerCredentials.createInsecure(), (err, port) => (err ? reject(err) : resolve(port)));
  });
}
