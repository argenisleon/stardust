import { AUTOSCALER } from "./autoscaler.js";
import * as engine from "./engine.js";
import { advice, type AdviceContext } from "./status-advice.js";
import type { Spec } from "./spec.js";

/**
 * What a cluster looks like right now, only reading: its nodes (and the node guard's marks), the apps,
 * the databases and every pod that is not well. For an agent asked "why does the page not load?", without
 * kubectl of its own (through the gateway, for one).
 */

interface Condition { type: string; status: string; reason?: string; message?: string }
interface Taint { key: string; effect: string }
interface K8sNode {
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  spec?: { unschedulable?: boolean; taints?: Taint[] };
  status?: { conditions?: Condition[] };
}
interface ContainerStatus { name: string; ready: boolean; restartCount: number; state?: { waiting?: { reason?: string; message?: string }; terminated?: { reason?: string; exitCode?: number } }; lastState?: { terminated?: { reason?: string; exitCode?: number } } }
interface Pod {
  metadata: { name: string; namespace: string; ownerReferences?: { kind: string }[] };
  spec?: { nodeName?: string; containers?: { name: string; image?: string }[] };
  status?: { phase?: string; conditions?: Condition[]; containerStatuses?: ContainerStatus[]; initContainerStatuses?: ContainerStatus[] };
}
interface Workload { metadata: { name: string; namespace?: string }; spec?: { replicas?: number }; status?: { readyReplicas?: number; replicas?: number } }
interface PgCluster { metadata: { name: string }; spec?: { instances?: number }; status?: { phase?: string; readyInstances?: number; currentPrimary?: string } }

export interface ClusterView {
  nodes: K8sNode[];
  pods: Pod[];
  apps: Workload[];
  databases: Workload[];
  postgres: PgCluster[];
}

const GUARD_TAINT = "node.kubernetes.io/out-of-service";
/** The namespaces stardust installs into; pods elsewhere are the user's own and only counted. */
const OURS = /^(kube-system|stardust-[a-z-]+|databases|cnpg-system|cert-manager)$/;

const isReady = (n: K8sNode) => n.status?.conditions?.find((c) => c.type === "Ready")?.status === "True";
const isControlPlane = (n: K8sNode) => n.metadata.labels?.["node-role.kubernetes.io/control-plane"] !== undefined;
const guarded = (n: K8sNode) => Boolean(n.spec?.taints?.some((t) => t.key === GUARD_TAINT));

function readiness(n: K8sNode): string {
  if (isReady(n)) return "Ready";
  const reason = n.status?.conditions?.find((c) => c.type === "Ready")?.reason;
  return reason ? `NOT READY (${reason})` : "NOT READY";
}

function nodeLine(n: K8sNode) {
  const marks = [readiness(n)];
  if (n.spec?.unschedulable) marks.push("no new pods (cordoned)");
  if (guarded(n)) marks.push("marked out of service by the node guard: its machine looks off");
  return { line: `- ${n.metadata.name} (${isControlPlane(n) ? "control plane" : "worker"}): ${marks.join("; ")}`, bad: marks.length > 1 || !isReady(n) };
}

/** A finished pod, or a job's that waits its turn: not a problem. */
const quiet = (p: Pod) => p.status?.phase === "Succeeded" || (Boolean(p.metadata.ownerReferences?.some((o) => o.kind === "Job")) && p.status?.phase !== "Failed");

function lastExit(c: ContainerStatus): string {
  const last = c.lastState?.terminated;
  if (last?.exitCode === undefined) return "";
  return `, last exit code ${last.exitCode}${last.reason ? ` (${last.reason})` : ""}`;
}

/** The first container that waits for something other than its pod starting: CrashLoopBackOff, an image that does not pull. */
function waiting(p: Pod): string | undefined {
  const statuses = [...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])];
  const c = statuses.find((x) => x.state?.waiting?.reason && x.state.waiting.reason !== "PodInitializing");
  return c ? `${c.state!.waiting!.reason} in ${c.name}${lastExit(c)}, ${c.restartCount} restart(s)` : undefined;
}

function pending(p: Pod): string {
  const sched = p.status?.conditions?.find((c) => c.type === "PodScheduled" && c.status === "False");
  // The scheduler adds why preempting would not help: nothing the user acts on.
  return sched?.message ? `Pending: ${sched.message.split(" preemption:")[0]!.slice(0, 200)}` : "Pending";
}

function notReady(p: Pod): string | undefined {
  const names = (p.status?.containerStatuses ?? []).filter((c) => !c.ready).map((c) => c.name);
  return names.length ? `running but not ready: ${names.join(", ")}` : undefined;
}

/** Why a pod is not well, in a few words; undefined when it is. */
function podTrouble(p: Pod): string | undefined {
  if (quiet(p)) return undefined;
  const phase = p.status?.phase;
  if (phase === "Pending") return waiting(p) ?? pending(p);
  if (phase === "Running") return waiting(p) ?? notReady(p);
  return waiting(p) ?? phase ?? "unknown";
}

const ready = (w: Workload) => `${w.status?.readyReplicas ?? 0} of ${w.spec?.replicas ?? w.status?.replicas ?? 0} ready`;
const short = (w: Workload) => (w.status?.readyReplicas ?? 0) < (w.spec?.replicas ?? 0);

const workloadLine = (w: Workload) => `- ${w.metadata.name}: ${ready(w)}${short(w) ? " (short)" : ""}`;
const pgShort = (c: PgCluster) => (c.status?.readyInstances ?? 0) < (c.spec?.instances ?? 0);
const pgLine = (c: PgCluster) =>
  `- PostgreSQL ${c.metadata.name}: ${c.status?.readyInstances ?? 0} of ${c.spec?.instances ?? 0} instance(s) ready, ${c.status?.phase ?? "no phase yet"}${c.status?.currentPrimary ? `, primary ${c.status.currentPrimary}` : ""}`;

/** The pods to list: stardust's, without the ones every node runs (network, disks) on a node that is down. */
function podsToShow(v: ClusterView, down: Set<string>) {
  const troubled = v.pods.map((p) => ({ p, why: podTrouble(p) })).filter((x) => x.why);
  const ours = troubled.filter((x) => OURS.test(x.p.metadata.namespace) || x.p.metadata.namespace === "stardust-apps");
  const onDown = ours.filter((x) => down.has(x.p.spec?.nodeName ?? "") && x.p.metadata.ownerReferences?.some((o) => o.kind === "DaemonSet"));
  return { shown: ours.filter((x) => !onDown.includes(x)), onDown: onDown.length, others: troubled.length - ours.length };
}

/** The text of status, with the problems first. */
export function describeStatus(cluster: string, v: ClusterView, ctx?: AdviceContext): string {
  const nodes = v.nodes.map(nodeLine);
  const down = new Set(v.nodes.filter((n) => !isReady(n)).map((n) => n.metadata.name));
  const { shown, onDown, others } = podsToShow(v, down);
  const dbs = [...v.postgres.map(pgLine), ...v.databases.map(workloadLine)];
  const problems = nodes.filter((n) => n.bad).length + shown.length + v.apps.filter(short).length + v.databases.filter(short).length + v.postgres.filter(pgShort).length;
  return [
    problems ? `Cluster '${cluster}': ${problems} problem(s) found.` : `Cluster '${cluster}': every node is Ready and everything stardust runs is well.`,
    "",
    "Nodes:", ...nodes.map((n) => n.line),
    ...(v.apps.length ? ["", "Apps:", ...v.apps.map(workloadLine)] : []),
    ...(dbs.length ? ["", "Databases:", ...dbs] : []),
    ...(shown.length ? ["", "Pods that are not well:", ...shown.map(({ p, why }) => `- ${p.metadata.namespace}/${p.metadata.name}${p.spec?.nodeName ? ` on ${p.spec.nodeName}` : ""}: ${why}`)] : []),
    ...(onDown ? ["", `${onDown} pod(s) that every node runs (network, disks) wait on the node that is down, until it is back.`] : []),
    ...(others ? ["", `${others} other pod(s) not well in namespaces stardust does not manage.`] : []),
    ...todo(v, ctx),
  ].join("\n");
}

/** What to do about what was found, when it is something stardust has seen before (status-advice.ts). */
function todo(v: ClusterView, ctx: AdviceContext | undefined): string[] {
  const lines = ctx ? advice(v.pods, ctx) : [];
  return lines.length ? ["", "What to do:", ...lines.map((l) => `- ${l}`)] : [];
}

type Run = (args: string[]) => Promise<string>;
const items = async <T>(run: Run, args: string[]): Promise<T[]> => {
  try {
    // SAFETY: kubectl get -o json always answers a List with items.
    return (JSON.parse(await run([...args, "-o", "json"])) as { items: T[] }).items;
  } catch {
    return [];
  }
};

/** Reads the cluster: nodes first, so an API that does not answer fails here with its reason. */
export async function clusterView(run: Run): Promise<ClusterView> {
  // SAFETY: kubectl get nodes -o json answers a NodeList.
  const nodes = (JSON.parse(await run(["get", "nodes", "--request-timeout=20s", "-o", "json"])) as { items: K8sNode[] }).items;
  const [pods, apps, databases, postgres] = await Promise.all([
    items<Pod>(run, ["get", "pods", "-A", "--request-timeout=20s"]),
    items<Workload>(run, ["get", "deployments", "-n", "stardust-apps", "--request-timeout=20s"]),
    items<Workload>(run, ["get", "statefulsets", "-n", "databases", "--request-timeout=20s"]),
    items<PgCluster>(run, ["get", "clusters.postgresql.cnpg.io", "-n", "databases", "--request-timeout=20s"]),
  ]);
  return { nodes, pods, apps, databases, postgres };
}

/** status for a cluster deployed from this folder; an API that does not answer is said, not thrown. */
export async function clusterStatus(spec: Spec): Promise<string> {
  const dir = engine.workdir(spec);
  let view: ClusterView;
  try {
    view = await clusterView((args) => engine.kubectl(dir, args));
  } catch (err) {
    // SAFETY: kubectl and engine only throw Error.
    const reason = (err as Error).message.split("\n").find((l) => l.trim()) ?? "no answer";
    return [
      `The Kubernetes API of '${spec.name}' does not answer: ${reason.slice(0, 300)}`,
      "Either the control plane machines are off or unreachable from here, the cluster was not deployed from this folder (no .stardust/<name>/kubeconfig), or this address is no longer in adminCidrs.",
      "Look at the machines in the provider's panel; if they are on, check that adminCidrs has the address this computer goes out with.",
    ].join("\n");
  }
  return describeStatus(spec.name, view, { provider: spec.provider, agentImage: AUTOSCALER.agentImage });
}
