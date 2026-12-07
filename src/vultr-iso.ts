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

/** The nodes that are Ready, from a NodeList (`kubectl get nodes -o json`, or the API). */
export function readyNodes(nodeList: string): string[] {
  const list = JSON.parse(nodeList) as { items?: { metadata?: { name?: string }; status?: { conditions?: { type: string; status: string }[] } }[] };
  return (list.items ?? []).filter((n) => n.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True")).map((n) => n.metadata?.name ?? "").filter(Boolean);
}

/**
 * Detaches the ISO of each server once its node has joined the cluster: before that Talos may still be
 * installing to the disk, and the reboot that detaching makes leaves a disk with nothing to boot (seen on
 * 2026-12-07: "Custom OS selected. Please mount an ISO"). A node Ready runs Talos from its disk already.
 * Waits for the ones not Ready yet, up to `tries`; returns what it detached and what it left.
 */
export async function detachWhenJoined(cluster: string, key: string, ready: () => Promise<string[]>, opts: { tries?: number; ms?: number; request?: Request } = {}): Promise<{ detached: string[]; left: string[] }> {
  const request = opts.request ?? fetch;
  const tries = opts.tries ?? 30;
  const detached: string[] = [];
  let left: Instance[] = [];
  for (let i = 0; i < tries; i++) {
    left = await mounted(cluster, key, request);
    const joined = new Set(await ready().catch(() => [] as string[]));
    for (const inst of left.filter((x) => joined.has(x.label))) {
      await call(key, request, "POST", `/instances/${inst.id}/iso/detach`);
      detached.push(inst.label);
    }
    left = left.filter((x) => !joined.has(x.label));
    if (!left.length) break;
    if (i < tries - 1) await new Promise((r) => setTimeout(r, opts.ms ?? 10_000));
  }
  return { detached: detached.sort(), left: left.map((x) => x.label).sort() };
}

/** For the output of apply: never throws, so a failure only warns. */
export async function detachIsosNote(cluster: string, key: string | undefined, ready: () => Promise<string[]>, opts: { tries?: number; ms?: number; request?: Request } = {}): Promise<string> {
  if (!key) return "";
  try {
    const { detached, left } = await detachWhenJoined(cluster, key, ready, opts);
    return [
      detached.length ? `Vultr: detached the Talos ISO from ${detached.join(", ")}; each reboots from its disk (about a minute), so a later reboot or resize does not boot the installer again.` : "",
      left.length ? `Warning: ${left.join(", ")} had not joined the cluster, so their Talos ISO stays attached: run apply again once they are Ready, or a reboot or resize leaves them halted in the installer.` : "",
    ].filter(Boolean).join("\n");
  } catch (err) {
    return `Warning: could not detach the Talos ISO from the servers (${(err as Error).message.split("\n")[0]}). Until it is detached, a node that reboots or is resized halts in the installer. Run apply again.`;
  }
}
