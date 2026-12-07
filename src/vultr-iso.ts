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

export const VULTR_ISO = {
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

/**
 * Detaches the ISO from the servers of a cluster that still have it, and returns their labels. Each of
 * them reboots from its disk. `only` limits it to some labels (the nodes an apply just created).
 */
export async function detachIsos(cluster: string, key: string, request: Request = fetch, only?: string[]): Promise<string[]> {
  const list = await call<{ instances?: Instance[] }>(key, request, "GET", `/instances?tag=${encodeURIComponent(VULTR_ISO.tag(cluster))}&per_page=500`);
  const detached: string[] = [];
  for (const inst of (list.instances ?? []).filter((i) => !only || only.includes(i.label))) {
    const iso = await call<{ iso_status?: { state?: string } }>(key, request, "GET", `/instances/${inst.id}/iso`);
    if (iso.iso_status?.state !== "isomounted") continue;
    await call(key, request, "POST", `/instances/${inst.id}/iso/detach`);
    detached.push(inst.label);
  }
  return detached.sort();
}

/** For the output of apply: never throws, so a failure only warns. */
export async function detachIsosNote(cluster: string, key: string | undefined, request: Request = fetch): Promise<string> {
  if (!key) return "";
  try {
    const done = await detachIsos(cluster, key, request);
    return done.length ? `Vultr: detached the Talos ISO from ${done.join(", ")}; each reboots from its disk (about a minute), so a later reboot or resize does not boot the installer again.` : "";
  } catch (err) {
    return `Warning: could not detach the Talos ISO from the servers (${(err as Error).message.split("\n")[0]}). Until it is detached, a node that reboots or is resized halts in the installer. Run apply again.`;
  }
}
