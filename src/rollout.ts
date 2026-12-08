import { createHash } from "node:crypto";
import { hasAutoscaling } from "./autoscaler.js";
import { ADDON_DEPLOYMENTS, ADDON_NAMESPACES, DETACH_SECONDS, downsizeCheck } from "./catalog.js";
import * as engine from "./engine.js";
import { checkFirewalls } from "./firewalls.js";
import { attachedTo } from "./storage.js";
import * as state from "./state.js";
import { expandLbs, makeNode, SIZES, type Members, type Node, type Size, type Spec } from "./spec.js";

/**
 * A rollout moves a running cluster from the applied spec to a new one while
 * keeping it online: nodes are added before any are touched, resized one at a
 * time after being drained, and drained before being removed.
 */

export type Step =
  /** Apply an intermediate layout. `removes` lists the only machines this step may delete. */
  | { kind: "apply"; title: string; spec: Spec; nodes: Node[]; removes: string[] }
  | { kind: "drain"; node: string }
  /** Wait for a node to be Ready; `rebooted` also waits for it to come back from a reboot. */
  | { kind: "waitReady"; node: string; rebooted: boolean }
  /** Wait until the API server of every one of these control plane nodes reaches its etcd member. */
  | { kind: "waitEtcd"; nodes: string[] }
  /** Give a load balancer time to act on a change of its nodes. */
  | { kind: "settle"; seconds: number; reason: string }
  | { kind: "uncordon"; node: string }
  | { kind: "forget"; node: string };

export interface RolloutOptions {
  /** Add a temporary node while resizing a pool so capacity never drops. Default true. */
  surge?: boolean;
  /** Allow resizing a single control plane node: workloads keep running, the Kubernetes API does not. */
  allowControlPlaneOutage?: boolean;
}

export interface RolloutPlan {
  /** Hash of the steps; `runRollout` only accepts the plan that was reviewed. */
  id: string;
  steps: Step[];
  /** Reasons the change cannot be made online. A plan with blockers must not run. */
  blockers: string[];
  notes: string[];
  /** The Kubernetes API is unreachable during part of the rollout (single control plane node being resized). */
  apiOutage: boolean;
}

/** Time for a load balancer to check new nodes and send them traffic (DigitalOcean: 5 good checks, 10 s apart). */
const ATTACH_SECONDS = 70;

interface Group {
  size: Size;
  count: number;
  autoscale?: { min: number; max: number };
}

const groupsOf = (spec: Spec): Map<string, Group> =>
  new Map<string, Group>([["cp", spec.controlPlane], ...spec.pools.map((p) => [p.name, p] as [string, Group])]);

export function planRollout(current: Spec, target: Spec, opts: RolloutOptions = {}, members: Members = {}): RolloutPlan {
  const surge = opts.surge ?? true;
  const blockers: string[] = [];
  const notes: string[] = [];
  const steps: Step[] = [];
  let apiOutage = false;
  const cur = groupsOf(current);
  const tgt = groupsOf(target);

  if (current.name !== target.name) blockers.push(`The spec is for cluster '${target.name}' but the deployed cluster is '${current.name}'.`);
  if (current.talosVersion !== target.talosVersion || current.kubernetesVersion !== target.kubernetesVersion) {
    blockers.push("Talos and Kubernetes version changes are not handled by rollout yet.");
  }
  if (current.controlPlane.count !== target.controlPlane.count) {
    blockers.push("Changing the number of control plane nodes changes etcd membership and the API endpoint; rollout does not handle it yet.");
  }
  if (current.provider !== target.provider || current.region !== target.region) {
    blockers.push("Moving a cluster to another provider or region replaces every node at once. Create a new cluster there, move the workloads, then remove the old cluster.");
  }
  if (blockers.length) return { id: "", steps: [], blockers, notes, apiOutage };

  // Pools that are being removed stay in the working spec until their nodes are gone.
  const working: Spec = { ...target, pools: [...target.pools, ...current.pools.filter((p) => !tgt.has(p.name))] };
  // Node number → size, per group. Autoscaled pools can have gaps in their numbering.
  const sizes = new Map<string, Map<number, Size>>();
  for (const [name, g] of cur) {
    const known = g.autoscale ? members[name] : undefined;
    const indices = known ?? Array.from({ length: g.count }, (_, k) => k + 1);
    sizes.set(name, new Map(indices.map((i) => [i, g.size])));
  }
  for (const name of tgt.keys()) if (!sizes.has(name)) sizes.set(name, new Map());

  /** Keys of the nodes currently kept out of their load balancer. */
  const detached = new Set<string>();
  const layout = (): Node[] =>
    [...sizes]
      .flatMap(([name, group]) => [...group].sort((x, y) => x[0] - y[0]).map(([i, size]) => makeNode(target.name, name, target, i, size)))
      .map((node) => (detached.has(node.key) ? { ...node, detached: true } : node));
  const nodeName = (group: string, index: number) => makeNode(target.name, group, target, index, "small").name;
  const nodeKey = (group: string, index: number) => makeNode(target.name, group, target, index, "small").key;
  const apply = (title: string, removes: string[] = []) => steps.push({ kind: "apply", title, spec: working, nodes: layout(), removes });

  const balanced = new Set(expandLbs(working).map((lb) => lb.group));
  // Load balancers may still be checking nodes added since the last wait.
  let checking = false;
  const detach = (name: string, indices: number[]) => {
    const serving = [...sizes.get(name)!.keys()].filter((i) => !detached.has(nodeKey(name, i)));
    // A load balancer is not left empty: when every node goes, so does the service.
    if (!balanced.has(name) || serving.length <= indices.length) return;
    if (checking) steps.push({ kind: "settle", seconds: ATTACH_SECONDS, reason: "the load balancer to send traffic to the new nodes" });
    checking = false;
    for (const i of indices) detached.add(nodeKey(name, i));
    apply(`Take ${indices.map((i) => nodeName(name, i)).join(", ")} out of the load balancer`);
    steps.push({ kind: "settle", seconds: DETACH_SECONDS, reason: "the load balancer to stop using the nodes taken out" });
  };
  const attach = (name: string, index: number) => {
    if (!detached.delete(nodeKey(name, index))) return;
    apply(`Return ${nodeName(name, index)} to the load balancer`);
    checking = true;
  };
  const gone = (name: string, index: number) => {
    sizes.get(name)!.delete(index);
    detached.delete(nodeKey(name, index));
  };

  // Workers first, control plane last, so the API stays stable while pools change.
  const order = [...sizes.keys()].filter((n) => n !== "cp").concat("cp");
  for (const name of order) {
    const group = sizes.get(name)!;
    const existing = [...group.keys()].sort((x, y) => x - y);
    const n = existing.length;
    const t = tgt.get(name);
    const from = cur.get(name)?.size;
    const to = t?.size ?? from!;
    const label = name === "cp" ? "control plane" : `pool ${name}`;
    // The autoscaler owns the node count of its pools; a rollout only brings it back within bounds.
    const m = !t ? 0 : t.autoscale && cur.has(name) ? Math.min(Math.max(n, t.autoscale.min), t.autoscale.max) : t.count;
    const next = () => Math.max(0, ...group.keys()) + 1;

    if (t && !t.autoscale && existing.some((index, k) => index !== k + 1)) {
      blockers.push(`${label} has gaps in its node numbering left by the autoscaler; turning autoscaling off for it is not supported yet.`);
      continue;
    }

    if (m > n) {
      const added: number[] = [];
      for (let k = n; k < m; k++) {
        added.push(next());
        group.set(added.at(-1)!, to);
      }
      apply(`Add ${m - n} node(s) to ${label}`);
      for (const i of added) steps.push({ kind: "waitReady", node: nodeName(name, i), rebooted: false });
      checking = balanced.has(name);
    }

    if (from !== undefined && from !== to && n > 0 && m > 0) {
      if (SIZES.indexOf(to) < SIZES.indexOf(from)) {
        // Checked before any step: a refusal halfway would leave a node drained and a temporary node running.
        const down = downsizeCheck(target.provider, from, to);
        if (down.error) {
          blockers.push(`${label}: ${down.error}`);
          continue;
        }
        if (down.warning) notes.push(`${label}: ${down.warning} If the provider rejects a node, the rollout stops there with that node drained.`);
      }
      // When the pool also shrinks, the nodes about to go are not worth resizing.
      const keep = existing.slice(0, Math.min(n, m));
      if (name === "cp" && n === 1) {
        if (!opts.allowControlPlaneOutage) {
          blockers.push("The control plane has a single node: resizing it takes the Kubernetes API offline while it reboots (workloads keep running). Use 3 control plane nodes, or allow the control plane outage explicitly.");
        } else {
          apiOutage = true;
          notes.push("The Kubernetes API will be unavailable while the single control plane node reboots; workloads keep running.");
        }
      }
      // Spare capacity already exists when the pool also grows (new nodes) or shrinks (nodes not yet removed).
      const temp = name !== "cp" && m === n && surge ? next() : undefined;
      if (name !== "cp" && m === n && !surge) {
        if (n === 1) blockers.push(`${label} has a single node and surge is disabled: its workloads would have nowhere to run during the resize.`);
        else notes.push(`${label} runs with one node less while each node is resized (surge is disabled).`);
      }
      if (temp) {
        group.set(temp, to);
        apply(`Add a temporary node to ${label} to keep capacity during the resize`);
        steps.push({ kind: "waitReady", node: nodeName(name, temp), rebooted: false });
        checking = balanced.has(name);
      }
      // With several control plane nodes, take one down only while the others hold the etcd quorum.
      const quorum: Step[] = name === "cp" && n > 1 ? [{ kind: "waitEtcd", nodes: existing.map((i) => nodeName(name, i)) }] : [];
      steps.push(...quorum);
      for (const i of keep) {
        steps.push({ kind: "drain", node: nodeName(name, i) });
        detach(name, [i]);
        group.set(i, to);
        apply(`Resize ${nodeName(name, i)}: ${from} → ${to}`);
        steps.push({ kind: "waitReady", node: nodeName(name, i), rebooted: true }, { kind: "uncordon", node: nodeName(name, i) });
        // An API server accepts connections before it reaches etcd, so this comes before it gets traffic.
        steps.push(...quorum);
        attach(name, i);
      }
      if (temp) {
        steps.push({ kind: "drain", node: nodeName(name, temp) });
        detach(name, [temp]);
        gone(name, temp);
        apply(`Remove the temporary node from ${label}`, [nodeKey(name, temp)]);
        steps.push({ kind: "forget", node: nodeName(name, temp) });
      }
    }

    if (m < n) {
      const removed = existing.slice(m);
      for (const i of [...removed].reverse()) steps.push({ kind: "drain", node: nodeName(name, i) });
      detach(name, removed);
      for (const i of removed) gone(name, i);
      apply(`Remove ${n - m} node(s) from ${label}`, removed.map((i) => nodeKey(name, i)));
      for (const i of removed) steps.push({ kind: "forget", node: nodeName(name, i) });
    }
  }

  if (steps.length === 0) {
    const changed = otherChanges(current, target);
    notes.push(`No node is added, resized or removed; the rollout only applies ${changed.length ? `the changes to ${changed.join(", ")}` : "the spec as it is (nothing differs)"}.`);
  }
  steps.push({ kind: "apply", title: "Converge to the target spec", spec: target, nodes: layout(), removes: [] });

  if (blockers.length) return { id: "", steps: [], blockers, notes, apiOutage };
  const id = createHash("sha256").update(JSON.stringify(steps)).digest("hex").slice(0, 16);
  return { id, steps, blockers, notes, apiOutage };
}

/** Parts of the spec that differ, other than the nodes the steps above handle. */
function otherChanges(current: Spec, target: Spec): string[] {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const keys = [...new Set([...Object.keys(current), ...Object.keys(target)])] as (keyof Spec)[];
  const changed = keys.filter((k) => k !== "pools" && k !== "controlPlane" && !same(current[k], target[k])).map((k) => `'${k}'`);
  const rest = (pool: Spec["pools"][number]) => ({ ...pool, count: undefined, size: undefined });
  for (const pool of target.pools) {
    const before = current.pools.find((p) => p.name === pool.name);
    if (before && !same(rest(before), rest(pool))) changed.push(`pool '${pool.name}'`);
  }
  const cp = (c: Spec["controlPlane"]) => ({ ...c, count: undefined, size: undefined });
  if (!same(cp(current.controlPlane), cp(target.controlPlane))) changed.push("'controlPlane'");
  return changed;
}

export function formatRollout(plan: RolloutPlan): string {
  const lines: string[] = [];
  if (plan.blockers.length) {
    lines.push("This change cannot be made online:", ...plan.blockers.map((b) => `- ${b}`));
  } else {
    lines.push(`Rollout ${plan.id}`);
    plan.steps.forEach((s, i) => {
      const text =
        s.kind === "apply" ? s.title
        : s.kind === "drain" ? `Drain ${s.node} (move its workloads to other nodes)`
        : s.kind === "waitReady" ? `Wait until ${s.node} is ${s.rebooted ? "back and " : ""}Ready`
        : s.kind === "waitEtcd" ? `Wait until etcd answers on ${s.nodes.join(", ")}`
        : s.kind === "settle" ? `Wait ${s.seconds} s for ${s.reason}`
        : s.kind === "uncordon" ? `Return ${s.node} to service`
        : `Remove ${s.node} from Kubernetes`;
      lines.push(`${String(i + 1).padStart(2)}. ${text}`);
    });
  }
  if (plan.notes.length) lines.push("", "Notes:", ...plan.notes.map((n) => `- ${n}`));
  return lines.join("\n");
}

// ---- Execution ---------------------------------------------------------------

export class RolloutError extends Error {}

/** External commands a rollout runs; replaced by fakes in tests. */
export interface Runner {
  tofu(args: string[]): Promise<string>;
  kubectl(args: string[]): Promise<string>;
  sleep(ms: number): Promise<void>;
  log(message: string): void;
}

export interface RunOptions {
  /** Proceed even when some workloads have a single replica and will be briefly offline. */
  allowDisruption?: boolean;
  readyTimeoutMs?: number;
  /** How long to wait for the disks of a drained node to be released. */
  detachTimeoutMs?: number;
}

const MACHINE = /^(hcloud_server|vultr_instance|digitalocean_droplet|google_compute_instance|google_compute_address|hcloud_load_balancer|vultr_load_balancer|digitalocean_loadbalancer|google_compute_global_address|google_compute_global_forwarding_rule)$/;
/** Waits for the state lock instead of failing when the autoscaler or another rollout holds it. */
const LOCK = "-lock-timeout=10m";

/**
 * Plans and applies the configuration on disk, but refuses if OpenTofu would
 * destroy a machine or load balancer other than `removes` (node keys). The
 * provider decides whether a change is in place or a replacement, so this is
 * what stops an unexpected replacement before it happens.
 */
/** Applies a step's plan, refusing one that would destroy machines it does not expect; returns the machines it changed. */
export async function applyGuarded(tofu: (args: string[]) => Promise<string>, removes: string[], title: string): Promise<string[]> {
  await tofu(["plan", "-input=false", "-no-color", LOCK, "-out=rollout.bin"]);
  const shown = JSON.parse(await tofu(["show", "-json", "rollout.bin"])) as {
    resource_changes?: { address: string; type: string; name: string; change: { actions: string[] } }[];
  };
  const unexpected = (shown.resource_changes ?? []).filter(
    (rc) => MACHINE.test(rc.type) && rc.change.actions.includes("delete") && !removes.includes(rc.name),
  );
  if (unexpected.length) {
    throw new RolloutError(`Stopped before '${title}': OpenTofu would destroy ${unexpected.map((u) => u.address).join(", ")}, which this step does not expect. Nothing was applied in this step.`);
  }
  await tofu(["apply", "-input=false", "-no-color", LOCK, "rollout.bin"]);
  return (shown.resource_changes ?? []).filter((rc) => MACHINE.test(rc.type) && rc.change.actions.some((a) => a !== "no-op" && a !== "read")).map((rc) => rc.name);
}

interface NodeStatus {
  ready: boolean;
  bootId: string;
}

async function nodeStatus(runner: Runner, node: string): Promise<NodeStatus | undefined> {
  let raw: string;
  try {
    raw = await runner.kubectl(["get", "node", node, "-o", "json"]);
  } catch {
    return undefined; // not registered yet, or the API is briefly unreachable
  }
  const obj = JSON.parse(raw) as { status?: { conditions?: { type: string; status: string }[]; nodeInfo?: { bootID?: string } } };
  return {
    ready: obj.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True") ?? false,
    bootId: obj.status?.nodeInfo?.bootID ?? "",
  };
}

/**
 * Control plane nodes whose API server cannot reach its etcd member. Each API
 * server is asked directly, past the load balancer; Talos points it at the
 * member on its own node, and the check is a read that needs quorum.
 */
async function withoutEtcd(runner: Runner, names: string[]): Promise<string[]> {
  let output: { nodes: { value: Record<string, string> }; api_endpoint: { value: string } };
  try {
    output = JSON.parse(await runner.tofu(["output", "-json"]));
  } catch {
    return names; // the state lives in the cluster, whose API can be briefly unreachable
  }
  const host = new URL(output.api_endpoint.value).hostname;
  const failing: string[] = [];
  for (const name of names) {
    const ip = output.nodes.value[name];
    try {
      if (!ip) throw new Error("unknown address");
      // Every API server certificate covers the cluster endpoint, not always the public address of the node.
      await runner.kubectl([`--server=https://${ip}:6443`, `--tls-server-name=${host}`, "get", "--raw=/readyz/etcd", "--request-timeout=10s"]);
    } catch {
      failing.push(name);
    }
  }
  return failing;
}

/** Workloads of the user that go offline when their only pod is evicted; stardust's own add-ons do not count. */
async function singleReplicaWorkloads(runner: Runner): Promise<string[]> {
  const raw = await runner.kubectl(["get", "deployments,statefulsets", "--all-namespaces", "-o", "json"]);
  const list = JSON.parse(raw) as { items: { kind: string; metadata: { namespace: string; name: string }; spec: { replicas?: number; template?: { metadata?: { labels?: Record<string, string> } } } }[] };
  const isAddon = (w: (typeof list.items)[number]) => ADDON_NAMESPACES.includes(w.metadata.namespace) || w.kind === "Deployment" && ADDON_DEPLOYMENTS.includes(`${w.metadata.namespace}/${w.metadata.name}`);
  const alone = (w: (typeof list.items)[number]) => (w.spec.replicas ?? 1) === 1;
  return [
    ...list.items.filter((w) => alone(w) && !isAddon(w)).map((w) => `${w.kind} ${w.metadata.namespace}/${w.metadata.name}`),
    ...(await singleInstanceDatabases(runner)),
  ];
}

/** Databases of CloudNativePG, which runs its pods itself. */
async function singleInstanceDatabases(runner: Runner): Promise<string[]> {
  const raw = await runner.kubectl(["get", "pods", "--all-namespaces", "-l", "cnpg.io/podRole=instance", "-o", "json"]);
  const pods = (JSON.parse(raw) as { items: { metadata: { namespace: string; labels: Record<string, string> } }[] }).items;
  const count = new Map<string, number>();
  for (const { metadata: m } of pods) {
    const key = `${m.namespace}/${m.labels["cnpg.io/cluster"]}`;
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  return [...count].filter(([, n]) => n === 1).map(([key]) => `Database ${key}`);
}

/** A drained pod is gone before its disk is released; the machine must not go away in between. */
async function waitDetached(runner: Runner, node: string, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  let problem = "";
  for (let attempt = 0; ; attempt++) {
    try {
      const attached = attachedTo(await runner.kubectl(["get", "volumeattachments", "-o", "json"]), [node]);
      if (attached.length === 0) return;
      problem = `these disks are still attached: ${attached.join(", ")}`;
    } catch (err) {
      problem = `the attached disks could not be listed (${(err as Error).message.split("\n")[0]})`;
    }
    if (Date.now() >= deadline) throw new RolloutError(`Stopped before changing the machine of ${node}: ${problem}. It is still running and takes no new pods; run 'kubectl uncordon ${node}' to return it to service.`);
    if (attempt === 0) runner.log(`    Waiting for the disks of ${node} to be released`);
    await runner.sleep(5_000);
  }
}

/**
 * One apply of a rollout. A machine that already had the size (a rollout run again after one cut short)
 * is not rebooted: waiting for it to come back from a reboot would wait until the time runs out (seen on
 * 2026-12-07), so it is no longer waited on as rebooting.
 */
async function applyStep(step: Extract<Step, { kind: "apply" }>, dir: string, runner: Runner, bootIds: Map<string, string>): Promise<void> {
  await engine.write(step.spec, dir, step.nodes);
  const changed = await applyGuarded(runner.tofu, step.removes, step.title);
  for (const n of step.nodes.filter((x) => bootIds.has(x.name) && !changed.includes(x.key))) bootIds.delete(n.name);
}

export async function runRollout(plan: RolloutPlan, target: Spec, dir: string, runner: Runner, opts: RunOptions = {}): Promise<void> {
  if (plan.blockers.length) throw new RolloutError(`Rollout refused:\n${plan.blockers.map((b) => `- ${b}`).join("\n")}`);
  const timeout = opts.readyTimeoutMs ?? 15 * 60_000;
  const bootIds = new Map<string, string>();

  if (plan.steps.some((s) => s.kind === "drain")) {
    const single = await singleReplicaWorkloads(runner);
    if (single.length && !opts.allowDisruption) {
      throw new RolloutError(
        `These workloads have a single replica and would be offline while their node is drained:\n${single.map((s) => `- ${s}`).join("\n")}\nRun them with at least 2 replicas, or allow the disruption explicitly. Nothing was changed.`,
      );
    }
  }

  for (const [index, step] of plan.steps.entries()) {
    const prefix = `[${index + 1}/${plan.steps.length}]`;
    switch (step.kind) {
      case "apply": {
        runner.log(`${prefix} ${step.title}`);
        await applyStep(step, dir, runner, bootIds);
        break;
      }
      case "drain": {
        runner.log(`${prefix} Draining ${step.node}`);
        const status = await nodeStatus(runner, step.node);
        if (status) bootIds.set(step.node, status.bootId);
        // No --force: pods without a controller, and disruption budgets that cannot be met, stop the rollout.
        await runner.kubectl(["drain", step.node, "--ignore-daemonsets", "--delete-emptydir-data", "--timeout=10m"]);
        await waitDetached(runner, step.node, opts.detachTimeoutMs ?? 5 * 60_000);
        break;
      }
      case "waitReady": {
        runner.log(`${prefix} Waiting for ${step.node}`);
        const before = bootIds.get(step.node);
        const deadline = Date.now() + timeout;
        for (;;) {
          const status = await nodeStatus(runner, step.node);
          // A node that just rebooted can still report its old Ready status for a while.
          if (status?.ready && (!step.rebooted || !before || status.bootId !== before)) break;
          if (Date.now() >= deadline) throw new RolloutError(`${step.node} did not become Ready in time. The rollout stopped; the remaining nodes were not touched.`);
          await runner.sleep(10_000);
        }
        break;
      }
      case "waitEtcd": {
        runner.log(`${prefix} Waiting for etcd on ${step.nodes.join(", ")}`);
        const deadline = Date.now() + timeout;
        for (;;) {
          const failing = await withoutEtcd(runner, step.nodes);
          if (failing.length === 0) break;
          if (Date.now() >= deadline) throw new RolloutError(`etcd did not answer in time on ${failing.join(", ")}. The rollout stopped before taking another control plane node down.`);
          await runner.sleep(10_000);
        }
        break;
      }
      case "settle":
        runner.log(`${prefix} Waiting ${step.seconds} s for ${step.reason}`);
        await runner.sleep(step.seconds * 1000);
        break;
      case "uncordon":
        runner.log(`${prefix} Returning ${step.node} to service`);
        await runner.kubectl(["uncordon", step.node]);
        break;
      case "forget":
        runner.log(`${prefix} Removing ${step.node} from Kubernetes`);
        await runner.kubectl(["delete", "node", step.node, "--ignore-not-found"]);
        break;
    }
  }
  await engine.saveApplied(target, dir);
}

/** Plans the rollout from the deployed cluster to `target`, with the nodes the autoscaler currently has. */
async function previewRollout(target: Spec, dir: string, opts: RolloutOptions = {}): Promise<{ current: Spec; plan: RolloutPlan }> {
  const current = await engine.loadApplied(dir);
  if (!current) throw new RolloutError(`Cluster '${target.name}' has not been deployed from this directory; use plan and apply for the first deployment.`);
  let members = {};
  if (hasAutoscaling(current)) {
    await state.init(dir, engine.tofu);
    members = await engine.loadMembers(current, dir);
  }
  return { current, plan: planRollout(current, target, opts, members) };
}

/** The rollout to a spec as its file has it, as the command line and the MCP tools both prepare it. */
export async function prepareRollout(spec: Spec, baseDir: string, opts: RolloutOptions = {}) {
  const dir = engine.workdir(spec);
  // New machines boot from the image of the cache it names: it must keep it where they are.
  const cache = await (await import("./cache/index.js")).useCache(spec, baseDir, dir);
  // Of a pair: with the port of its databases open to the nodes of the other cluster (pair.ts).
  const target = await (await import("./pair.js")).openToPeer(spec, baseDir);
  return { target, dir, cache, rollout: (await previewRollout(target, dir, opts)).plan };
}

/**
 * Runs the rollout that was reviewed as `expectedId`, with the real tools.
 *
 * Node autoscaling is paused for the duration, so the two never change
 * machines at once. The state normally lives in the cluster, which cannot
 * store it while its only control plane node reboots, so for that case it is
 * kept on disk until the rollout ends.
 */
export async function executeRollout(target: Spec, dir: string, expectedId: string, log: (message: string) => void, opts: RolloutOptions & RunOptions = {}): Promise<void> {
  const { current } = await previewRollout(target, dir, opts);
  const paused = hasAutoscaling(current);
  if (paused) {
    log("Pausing node autoscaling");
    await engine.pauseAutoscaler(dir);
  }
  try {
    // Planned again now that the autoscaler can no longer change the nodes.
    const { plan } = await previewRollout(target, dir, opts);
    if (plan.blockers.length) throw new RolloutError(`Rollout refused:\n${plan.blockers.map((b) => `- ${b}`).join("\n")}`);
    if (plan.id !== expectedId) {
      throw new RolloutError(`The rollout is no longer the one that was reviewed (now ${plan.id}): the spec changed, or the autoscaler added or removed nodes. Review it again.`);
    }
    if (plan.apiOutage && (await engine.state.backendOf(dir)) === "kubernetes") {
      log("Keeping the state on disk while the control plane node is resized");
      await engine.state.moveToDisk(dir, engine.tofu, () => engine.write(current, dir));
    }
    await runRollout(plan, target, dir, await realRunner(dir, log), opts);
    // Also starts node autoscaling again, with the new spec.
    log(await engine.settle(target, dir, current));
  } catch (err) {
    if (paused) await engine.resumeAutoscaler(dir).catch(() => log("Warning: node autoscaling could not be resumed; it is still paused."));
    throw err;
  }
  const firewalls = await checkFirewalls(target);
  if (firewalls) log(firewalls);
  // A control plane node replaced has a new address, which the Vultr keys kept in the cluster must allow.
  const { allowNodes } = await import("./vultr-setup.js");
  for (const line of await allowNodes(target, (args) => engine.kubectl(dir, args))) log(line);
}

/** Runner that uses the real OpenTofu and kubectl binaries against the cluster's working directory. */
export async function realRunner(dir: string, log: (message: string) => void): Promise<Runner> {
  await state.init(dir, engine.tofu);
  await engine.writeKubeconfig(dir);
  await engine.kubectl(dir, ["version", "--client"]);
  return {
    tofu: (args) => engine.tofu(dir, args),
    kubectl: (args) => engine.kubectl(dir, args),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log,
  };
}
