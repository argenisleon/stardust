/**
 * Vultr boots a server from the Talos ISO it was created with, which installs Talos to the disk. The ISO
 * stays attached, and any later reboot that goes through the firmware (a resize, a reboot, Vultr's own
 * maintenance) boots it again: Talos sees it is already installed and halts ("Please reboot from the disk"),
 * so the node never comes back. Seen on 2026-12-07 resizing a control plane node.
 *
 * Detaching the ISO once Talos is installed fixes it. Vultr reboots the server to do it, from the disk; the
 * node is back in about a minute. compile.ts tells OpenTofu to ignore the change.
 */

type Request = typeof fetch;

const VULTR_ISO = {
  /** The tag every server of a cluster carries (compile.ts). */
  tag: (cluster: string) => `stardust-${cluster}`,
};

interface Instance { id: string; label: string }

async function vultrCall(key: string, request: Request, method: string, path: string): Promise<{ status: number; body: string }> {
  let last = { status: 0, body: "" };
  // A connection that leaves through an address the key's user does not allow is refused: try again.
  for (let i = 0; i < 4; i++) {
    const res = await request(`https://api.vultr.com/v2${path}`, { method, headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30_000) });
    last = { status: res.status, body: await res.text() };
    if (!(res.status === 401 && /Unauthorized IP/.test(last.body))) return last;
  }
  return last;
}

async function call<T>(key: string, request: Request, method: string, path: string): Promise<T> {
  const { status, body } = await vultrCall(key, request, method, path);
  if (status >= 400) throw new Error(`Vultr answered ${method} ${path.split("?")[0]}: HTTP ${status} ${body.slice(0, 200)}`);
  return (body ? JSON.parse(body) : undefined) as T;
}

/** The servers of the cluster whose ISO is still attached. */
async function mounted(cluster: string, key: string, request: Request): Promise<Instance[]> {
  const list = await call<{ instances?: Instance[] }>(key, request, "GET", `/instances?tag=${encodeURIComponent(VULTR_ISO.tag(cluster))}&per_page=500`);
  const out: Instance[] = [];
  for (const inst of list.instances ?? []) {
    const iso = await call<{ iso_status?: { state?: string } }>(key, request, "GET", `/instances/${inst.id}/iso`);
    if (iso.iso_status?.state === "isomounted") out.push(inst);
  }
  return out;
}

/** What the cluster says of its nodes, for deciding whose ISO can go. */
export interface NodeState {
  /** The nodes that are Ready, with the moment of their last heartbeat (ms). */
  ready: Record<string, number>;
  /**
   * Nodes that joined long ago and do not answer: with the ISO still attached, one of them rebooted
   * into the installer and halted there. Detaching its ISO is what brings it back.
   */
  halted: string[];
}

const HALTED_AFTER_MS = 10 * 60_000;

interface K8sNode {
  metadata?: { name?: string; creationTimestamp?: string };
  status?: { conditions?: { type: string; status: string; lastHeartbeatTime?: string }[] };
}

/** Reads a NodeList (`kubectl get nodes -o json`, or the API). */
export function nodeState(nodeList: string, now = Date.now()): NodeState {
  // SAFETY: the body of a Kubernetes NodeList.
  const items = (JSON.parse(nodeList) as { items?: K8sNode[] }).items ?? [];
  const state: NodeState = { ready: {}, halted: [] };
  for (const n of items) {
    const name = n.metadata?.name;
    if (!name) continue;
    const condition = n.status?.conditions?.find((c) => c.type === "Ready");
    if (condition?.status === "True") state.ready[name] = Date.parse(condition.lastHeartbeatTime ?? "") || 0;
    // A node that just registered is not Ready for a moment: only one that has been there a while counts.
    else if (now - (Date.parse(n.metadata?.creationTimestamp ?? "") || now) > HALTED_AFTER_MS) state.halted.push(name);
  }
  return state;
}

export interface DetachOptions {
  /** How many times to look for nodes that have not joined yet, and how long between looks. */
  tries?: number;
  ms?: number;
  /** How many times to look for a node to come back after its ISO was detached. */
  backTries?: number;
  request?: Request;
}

export interface DetachResult {
  detached: string[];
  /** Servers that keep their ISO: their node never joined. */
  left: string[];
  /** A node that did not come back after its ISO was detached; the rest were not touched. */
  stuck?: string;
  /** Why the nodes could not be read, when they never could. */
  unread?: string;
}

/**
 * Detaches the ISO of each server once its node has joined the cluster: before that Talos may still be
 * installing to the disk, and the reboot that detaching makes leaves a disk with nothing to boot (seen on
 * 2026-12-07: "Custom OS selected. Please mount an ISO"). A node Ready runs Talos from its disk already.
 *
 * One server at a time, waiting for its node to be Ready again before the next: all at once reboots
 * the whole cluster (seen the same day: two control plane nodes and both workers together). If one
 * does not come back it stops there, with the others untouched.
 */
export async function detachWhenJoined(cluster: string, key: string, nodes: () => Promise<NodeState>, opts: DetachOptions = {}): Promise<DetachResult> {
  const request = opts.request ?? fetch;
  const pause = () => new Promise((r) => setTimeout(r, opts.ms ?? 10_000));
  const detached: string[] = [];
  let unread: string | undefined;
  const look = async (): Promise<NodeState> => {
    try {
      const state = await nodes();
      unread = undefined;
      return state;
    } catch (err) {
      unread = (err as Error).message.split("\n")[0];
      return { ready: {}, halted: [] };
    }
  };
  // Back: Ready with a heartbeat newer than the one it had (a kubelet says so as it starts; otherwise
  // only every 5 minutes, so the old one is not mistaken for it). A node that was halted had none.
  const back = async (label: string, before: number | undefined): Promise<boolean> => {
    for (let i = 0; i < (opts.backTries ?? 40); i++) {
      await pause();
      const beat = (await look()).ready[label];
      if (beat !== undefined && (before === undefined || beat > before)) return true;
    }
    return false;
  };
  let left: Instance[] = [];
  for (let i = 0; i < (opts.tries ?? 30); ) {
    left = await mounted(cluster, key, request);
    if (!left.length) break;
    const state = await look();
    const next = left.find((x) => x.label in state.ready || state.halted.includes(x.label));
    if (!next) {
      if (++i < (opts.tries ?? 30)) await pause();
      continue;
    }
    await call(key, request, "POST", `/instances/${next.id}/iso/detach`);
    detached.push(next.label);
    left = left.filter((x) => x.id !== next.id);
    if (!(await back(next.label, state.ready[next.label]))) return { detached: detached.sort(), left: left.map((x) => x.label).sort(), stuck: next.label };
  }
  return { detached: detached.sort(), left: left.map((x) => x.label).sort(), ...(unread && !detached.length ? { unread } : {}) };
}

/** What apply says of a run of detachWhenJoined. */
function describeDetach({ detached, left, stuck, unread }: DetachResult): string {
  return [
    detached.length ? `Vultr: detached the Talos ISO from ${detached.join(", ")}, one at a time; each rebooted from its disk, so a later reboot or resize does not boot the installer again.` : "",
    stuck ? `Warning: ${stuck} did not come back within the wait after its Talos ISO was detached, so the others keep theirs${left.length ? ` (${left.join(", ")})` : ""}. Look at ${stuck} in the Vultr panel, and run apply again once it is Ready.` : "",
    !stuck && left.length ? `Warning: ${left.join(", ")} had not joined the cluster${unread ? ` (the nodes could not be read: ${unread})` : ""}, so their Talos ISO stays attached: run apply again once they are Ready, or a reboot or resize leaves them halted in the installer.` : "",
  ].filter(Boolean).join("\n");
}

/** For the output of apply: never throws, so a failure only warns. */
export async function detachIsosNote(cluster: string, key: string | undefined, nodes: () => Promise<NodeState>, opts: DetachOptions = {}): Promise<string> {
  if (!key) return "";
  try {
    return describeDetach(await detachWhenJoined(cluster, key, nodes, opts));
  } catch (err) {
    return `Warning: could not detach the Talos ISO from the servers (${(err as Error).message.split("\n")[0]}). Until it is detached, a node that reboots or is resized halts in the installer. Run apply again.`;
  }
}
