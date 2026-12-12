/**
 * What `status` says to do about what it found, for the cases stardust has
 * already seen in a real cluster: an agent image from an older stardust, a
 * cluster installed before a piece existed, a known fault of a provider. They
 * are read from the cluster, so they are said only when they apply, instead of
 * a skill carrying "clusters applied before <date>" for every one.
 */

interface Exit { exitCode?: number }
interface Container { name: string; state?: { waiting?: { reason?: string } }; lastState?: { terminated?: Exit } }
export interface AdvicePod {
  metadata: { name: string; namespace: string };
  spec?: { nodeName?: string; containers?: { name: string; image?: string }[] };
  status?: { containerStatuses?: Container[] };
}

export interface AdviceContext {
  provider: string;
  /** The agent image this stardust installs. */
  agentImage: string;
}

const AGENT = /stardust-agent:(\d+)\.(\d+)\.(\d+)/;
type Version = [number, number, number];

const versionOf = (image: string | undefined): Version | undefined => {
  const m = AGENT.exec(image ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
};
const older = (a: Version, b: Version): boolean => a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2];
const show = (v: Version) => v.join(".");

/** What each piece that runs the agent image is, by its namespace. */
const PIECES: Record<string, string> = {
  "kube-system": "node autoscaling",
  "stardust-apps": "the deployer of the apps",
  "stardust-storage": "the node guard",
  "stardust-telemetry": "the watcher of the exporters",
};

/** The pieces of the cluster that run an agent image older than this stardust's, each once. */
function oldAgents(pods: AdvicePod[], wanted: Version): { piece: string; version: Version }[] {
  const found = new Map<string, Version>();
  for (const p of pods) {
    for (const c of p.spec?.containers ?? []) {
      const v = versionOf(c.image);
      if (v && older(v, wanted)) found.set(PIECES[p.metadata.namespace] ?? `${p.metadata.namespace}/${c.name}`, v);
    }
  }
  return [...found].map(([piece, version]) => ({ piece, version }));
}

function agentAdvice(pods: AdvicePod[], ctx: AdviceContext): string[] {
  const wanted = versionOf(ctx.agentImage);
  if (!wanted) return [];
  const old = oldAgents(pods, wanted);
  if (!old.length) return [];
  const lines = [
    `This cluster runs pieces of an older stardust (${old.map((o) => `${o.piece}: agent ${show(o.version)}`).join("; ")}); this one carries agent ${show(wanted)}, with fixes made since. plan and apply with the current spec update them: a plan that changes no machine still installs the platform and the apps again.`,
  ];
  // Seen on 2026-12-08: OpenTofu detached the disks the driver had attached, on any change of machines.
  if (ctx.provider === "gcp" && old.some((o) => older(o.version, [0, 1, 20]))) {
    lines.push("On Google Cloud, with an agent older than 0.1.20, a change of machines (apply, rollout, the autoscaler) detaches the disks of the databases, which then fail with 'Input/output error'. The data is on the disk: delete the pods of that database (kubectl -n databases delete pod <name>) and the disk driver attaches it again, in a few minutes. Updating as above stops it from happening again.");
  }
  return lines;
}

/** The providers whose machines the node guard can ask about (node-guard.ts). */
const GUARDED = new Set(["digitalocean", "vultr", "gcp", "aws"]);

/** Volumes installed before the node guard existed (agent 0.1.8) have none: a database then waits about 6 minutes for a disk when its node goes off. */
function guardAdvice(pods: AdvicePod[], ctx: AdviceContext): string[] {
  const storage = pods.filter((p) => p.metadata.namespace === "stardust-storage");
  if (!GUARDED.has(ctx.provider) || !storage.length || storage.some((p) => p.metadata.name.startsWith("stardust-node-guard"))) return [];
  return ["The volumes of this cluster have no node guard (they were installed before it existed): when a machine goes off, a database on it waits about 6 minutes for its disk instead of about 80 s. The platform command with --yes (platform_plan and platform_apply in the MCP) adds it."];
}

/** Seen on Vultr after a node was powered off abruptly: an image on that node was left corrupt, and the controller of the disks ends with code 139. */
function vultrDiskAdvice(pods: AdvicePod[]): string[] {
  const broken = pods.find((p) => p.metadata.name.startsWith("csi-vultr-controller")
    && (p.status?.containerStatuses ?? []).some((c) => c.state?.waiting?.reason === "CrashLoopBackOff" && c.lastState?.terminated?.exitCode === 139));
  if (!broken) return [];
  const node = broken.spec?.nodeName ?? "<its node>";
  return [`The controller of Vultr's disks (${broken.metadata.name}) keeps ending with code 139 on ${node}: an image on that node was left corrupt, usually after it was powered off abruptly, and until it runs no disk is attached (databases stay in ContainerCreating). By hand: kubectl cordon ${node}, then kubectl delete pod ${broken.metadata.name} -n ${broken.metadata.namespace}, so it starts on another control plane node.`];
}

/** What to do about what status found; empty when nothing known applies. */
export function advice(pods: AdvicePod[], ctx: AdviceContext): string[] {
  return [...vultrDiskAdvice(pods), ...agentAdvice(pods, ctx), ...guardAdvice(pods, ctx)];
}
