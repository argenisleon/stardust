import { expandNodes, type Spec } from "./spec.js";

/**
 * DigitalOcean can list a tag on a firewall and still not apply the firewall to
 * the machines with that tag. The nodes then refuse everything the firewall
 * allows, or allow everything if no other firewall covers them. The only
 * reliable answer is the list of firewalls of each machine.
 */

type Env = Record<string, string | undefined>;

export interface FirewallApi {
  /** Machines of the cluster. */
  droplets(): Promise<{ id: number; name: string }[]>;
  firewalls(): Promise<{ id: string; name: string; tags: string[] }[]>;
  /** IDs of the firewalls that apply to a machine. */
  appliedTo(dropletId: number): Promise<string[]>;
  untag(firewallId: string): Promise<void>;
  tag(firewallId: string): Promise<void>;
}

const tagOf = (cluster: string): string => `stardust-${cluster}`;

export function firewallApi(cluster: string, env: Env = process.env, request: typeof fetch = fetch): FirewallApi {
  const tag = tagOf(cluster);
  const call = async (method: string, rest: string, body?: unknown): Promise<Response> => {
    const token = env.DIGITALOCEAN_TOKEN?.trim();
    if (!token) throw new Error("DIGITALOCEAN_TOKEN is not set");
    const res = await request(`https://api.digitalocean.com/v2/${rest}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`DigitalOcean answered HTTP ${res.status}`);
    return res;
  };
  const list = async <T>(rest: string, key: string): Promise<T[]> => {
    const found: T[] = [];
    for (let page = 1; ; page++) {
      const body = (await (await call("GET", `${rest}${rest.includes("?") ? "&" : "?"}per_page=200&page=${page}`)).json()) as Record<string, unknown> & { links?: { pages?: { next?: string } } };
      // A list without elements may come as null.
      if (!(key in body)) throw new Error("DigitalOcean answered something unexpected");
      found.push(...((body[key] as T[] | null) ?? []));
      if (!body.links?.pages?.next) return found;
    }
  };
  return {
    droplets: () => list(`droplets?tag_name=${encodeURIComponent(tag)}`, "droplets"),
    firewalls: async () => (await list<{ id: string; name: string; tags: string[] | null }>("firewalls", "firewalls")).map((f) => ({ id: f.id, name: f.name, tags: f.tags ?? [] })),
    appliedTo: async (id) => (await list<{ id: string }>(`droplets/${id}/firewalls`, "firewalls")).map((f) => f.id),
    untag: async (id) => void (await call("DELETE", `firewalls/${id}/tags`, { tags: [tag] })),
    tag: async (id) => void (await call("POST", `firewalls/${id}/tags`, { tags: [tag] })),
  };
}

export class FirewallError extends Error {}

interface Options {
  api?: FirewallApi;
  sleep?: (ms: number) => Promise<void>;
}

const CHECK_MS = 10_000;
/** A firewall may take a moment to reach a machine that was just created. */
const PATIENCE = 4;
/** Two in a row: a firewall has been seen to apply and stop applying soon after. */
const STEADY = 2;
const REPAIRS = 2;

/**
 * Makes sure both firewalls of the cluster apply to all of its DigitalOcean
 * machines, attaching them again when they do not. Returns what it did, and
 * throws when the nodes are left without them.
 */
export async function ensureFirewalls(spec: Spec, opts: Options = {}): Promise<string> {
  if (!expandNodes(spec).some((n) => n.provider === "digitalocean")) return "";
  const api = opts.api ?? firewallApi(spec.name);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tag = tagOf(spec.name);
  const ours = [`${spec.name}-base`, `${spec.name}-peers`];
  const repaired = new Set<string>();
  const repairs = new Map<string, number>();
  let steady = 0;
  let patience = PATIENCE;
  let first = true;
  for (;;) {
    if (!first) await sleep(CHECK_MS);
    first = false;
    const [droplets, all] = await Promise.all([api.droplets(), api.firewalls()]);
    const firewalls = ours.map((name) => {
      const named = all.filter((f) => f.name === name);
      if (named.length !== 1) throw new FirewallError(`Expected one firewall called ${name} and found ${named.length}.`);
      // Never change a firewall that also covers something else.
      if (named[0].tags.some((t) => t !== tag)) throw new FirewallError(`The firewall ${name} has tags that are not of this cluster.`);
      return named[0];
    });
    const applied = new Map(await Promise.all(droplets.map(async (d) => [d.id, new Set(await api.appliedTo(d.id))] as const)));
    const missing = firewalls.filter((f) => droplets.some((d) => !applied.get(d.id)!.has(f.id)));
    if (droplets.length && !missing.length) {
      if (++steady < STEADY) continue;
      return [...repaired].map((name) => `DigitalOcean was not applying the firewall ${name} to the nodes; it was attached again.`).join("\n");
    }
    steady = 0;
    if (--patience > 0) continue;
    if (!droplets.length) throw new FirewallError(`No machine has the tag ${tag}, so no firewall covers the cluster.`);
    for (const f of missing) {
      const names = droplets.filter((d) => !applied.get(d.id)!.has(f.id)).map((d) => d.name).join(", ");
      const problem = `DigitalOcean does not apply the firewall ${f.name} to ${names}.`;
      const done = repairs.get(f.id) ?? 0;
      if (done >= REPAIRS) throw new FirewallError(`${problem} Attaching it again did not help. Check it in the DigitalOcean panel before using the cluster.`);
      // Taking it off for a moment must not leave a machine without any firewall of the cluster.
      const other = firewalls.find((x) => x.id !== f.id)!;
      if (droplets.some((d) => applied.get(d.id)!.has(f.id) && !applied.get(d.id)!.has(other.id))) {
        throw new FirewallError(`${problem} It was not attached again because it is the only firewall of other nodes. Check it in the DigitalOcean panel before using the cluster.`);
      }
      // Whether or not this fails, the firewall must end up with its tag.
      await api.untag(f.id).catch(() => undefined);
      await attach(api, f.id, sleep);
      repairs.set(f.id, done + 1);
      repaired.add(f.name);
    }
    patience = PATIENCE;
  }
}

/** Not being able to ask is only a warning: the change itself was made. */
export async function checkFirewalls(spec: Spec, opts: Options = {}): Promise<string> {
  try {
    return await ensureFirewalls(spec, opts);
  } catch (err) {
    if (err instanceof FirewallError) throw err;
    return `Warning: could not check that the firewalls apply to the nodes (${(err as Error).message}).`;
  }
}

/** Not left untagged because of one failed request. */
async function attach(api: FirewallApi, id: string, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await api.tag(id);
    } catch (err) {
      if (attempt === 5) throw new FirewallError(`The firewall ${id} could not be attached again (${(err as Error).message}). Run plan and apply again.`);
      await sleep(3_000);
    }
  }
}
