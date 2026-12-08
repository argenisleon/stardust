import { randomBytes } from "node:crypto";
import { AUTOSCALER_TOKEN } from "./autoscaler.js";
import { isWitness, type Holder } from "./credentials.js";
import { kubectl, workdir } from "./engine.js";
import { requirements, VULTR_SETUP, witnessRequirements } from "./requirements.js";
import { SpecError, type Spec } from "./spec.js";
import { STORAGE } from "./storage.js";

/**
 * Creates for a spec the Vultr users it needs, each with a policy of only the permissions requirements
 * lists, and their API keys, from one key that may manage users and policies (docs/tokens.md). Keeps the
 * Access Control of each user in step: the deploy user allows adminCidrs, the users kept in the cluster
 * allow the addresses of its nodes, which change when nodes are replaced.
 */

type Env = Record<string, string | undefined>;
type Request = typeof fetch;
type Call = <T>(method: string, path: string, body?: object) => Promise<T>;

const crud = (prefix: string) => ["Create", "Read", "List", "Update", "Delete"].map((v) => `${prefix}.${v}`);

/** The IAM actions of each permission, in the words requirements uses (those of Vultr's panel). */
const ACTIONS: Record<string, string[]> = {
  instances: crud("compute.instance"),
  ISOs: ["compute.iso.Create", "compute.iso.Read", "compute.iso.List", "compute.iso.Delete"],
  "firewall groups": crud("network.firewall"),
  "load balancers": crud("network.loadbalancer"),
  "reserved IPs": crud("network.reservedip"),
  "block storage": crud("storage.block"),
  "VFS: list, read": ["storage.vfs.List", "storage.vfs.Read"],
  "ISOs: list, read": ["compute.iso.List", "compute.iso.Read"],
  "firewall groups: list, read, update": ["network.firewall.List", "network.firewall.Read", "network.firewall.Update"],
};
const POLICY_VERSION = "2026-03-20";

export function actionsFor(permissions: string[]): string[] {
  const unknown = permissions.filter((p) => !(p in ACTIONS));
  if (unknown.length) throw new SpecError(`No Vultr IAM action is known for ${unknown.join(", ")}; add it to src/vultr-setup.ts.`);
  return [...new Set(permissions.flatMap((p) => ACTIONS[p]!))];
}

/** A user stardust keeps for the cluster: whose key it is, what it may do, and where it may be used from. */
interface Role {
  env: string;
  user: string;
  permissions: string[];
  /** adminCidrs, or the addresses of the nodes, which call Vultr from inside the cluster. */
  from: "admin" | "nodes";
}

export function roles(spec: Holder): Role[] {
  if (spec.provider !== "vultr") return [];
  // The witness's key is used only from where it is managed: one user, allowing adminCidrs.
  if (isWitness(spec)) return [{ env: "VULTR_API_KEY", user: `stardust-witness-${spec.name}`, from: "admin", permissions: witnessRequirements(spec)[0]!.permissions }];
  const list = requirements(spec);
  const suffix: Record<string, { user: string; from: Role["from"] }> = {
    VULTR_API_KEY: { user: `stardust-${spec.name}`, from: "admin" },
    [AUTOSCALER_TOKEN]: { user: `stardust-${spec.name}-autoscaler`, from: "nodes" },
    [STORAGE.tokenEnv]: { user: `stardust-${spec.name}-disks`, from: "nodes" },
  };
  return list.filter((r) => r.name in suffix).map((r) => ({ env: r.name, ...suffix[r.name]!, permissions: r.permissions }));
}

interface Subnet { subnet: string; subnet_size: number }
const cidr = (s: Subnet) => `${s.subnet}/${s.subnet_size}`;
const subnetOf = (c: string): Subnet => {
  const [subnet, size] = c.split("/");
  return { subnet: subnet!, subnet_size: Number(size ?? (subnet!.includes(":") ? 128 : 32)) };
};

export interface UserPlan {
  role: Role;
  /** Id of the user when it already exists. */
  id?: string;
  /** A key is created: its variable is not set. */
  key: boolean;
  allow: string[];
  disallow: string[];
  /** The policy of a user that exists lacks actions the spec now needs (a load balancer added, say). */
  policy?: { id: string; actions: string[]; gains: string[] };
}

export interface VultrSetupPlan {
  users: UserPlan[];
  notes: string[];
}

/** Vultr limits how often users are created ("Rate limit hit", seen making the users of a second cluster in a row). */
const RATE_LIMIT = { tries: 5, ms: 20_000 };
const limited = (status: number, text: string) => status === 429 || /rate limit/i.test(text);

function vultr(key: string, request: Request, pause = RATE_LIMIT.ms): Call {
  return async <T>(method: string, path: string, body?: object): Promise<T> => {
    const send = async () => {
      const r = await request(`https://api.vultr.com/v2${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      return { ok: r.ok, status: r.status, text: await r.text() };
    };
    let res = await send();
    // Nothing was created by a call the limit refused, so sending it again is safe.
    for (let i = 1; i < RATE_LIMIT.tries && !res.ok && limited(res.status, res.text); i++) {
      await new Promise((r) => setTimeout(r, pause));
      res = await send();
    }
    const text = res.text;
    if (!res.ok) {
      const why = (() => { try { return (JSON.parse(text) as { error?: string }).error ?? text; } catch { return text; } })();
      // Seen on 2026-12-07: after many users made in one day, Vultr refused new ones for hours.
      const later = limited(res.status, text) ? ". Vultr limits how many users an account makes: it may refuse for hours after many in a day. What was made is kept; run it again later." : "";
      throw new SpecError(`Vultr answered ${method} ${path.split("?")[0]}: HTTP ${res.status} ${why}`.trim() + later);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  };
}

function setupCall(env: Env, request: Request): Call {
  const key = env[VULTR_SETUP.env]?.trim();
  if (!key) throw new SpecError(`Creating the Vultr users needs ${VULTR_SETUP.env}: the key of a user whose policy allows only ${VULTR_SETUP.permissions.join("; ")}. Enter it with credentials.`);
  return vultr(key, request);
}

const set = (env: Env, name: string) => !!env[name]?.trim();

const asCidr = (n: string) => (n.includes("/") ? n : `${n}/${n.includes(":") ? 128 : 32}`);

/**
 * What a user should allow. The keys used from inside the cluster allow its nodes, and the disks one the
 * person's addresses too: destroy lists and deletes the disks from there, with the cluster already gone.
 */
const wantedFrom = (spec: Holder, role: Role, nodes: string[] | undefined): string[] => [
  ...(role.from === "admin" || role.env === STORAGE.tokenEnv ? ("adminCidrs" in spec ? (spec.adminCidrs ?? []) : []) : []),
  ...(role.from === "nodes" ? (nodes ?? []).map(asCidr) : []),
];

/** One role: is the user there, is its key set, and what its Access Control lacks or has too much of. */
async function planRole(call: Call, spec: Holder, role: Role, env: Env, users: { id: string; name: string }[], nodes: string[] | undefined): Promise<UserPlan> {
  const id = users.find((u) => u.name === role.user)?.id;
  const wanted = wantedFrom(spec, role, nodes);
  const current = id ? ((await call<{ ip_whitelist?: Subnet[] }>("GET", `/users/${id}/ip-whitelist`)).ip_whitelist ?? []).map(cidr) : [];
  // adminCidrs only adds: the person may have allowed more addresses of their own. And with the nodes
  // not known (the cluster does not answer), none is taken out.
  const disallow = role.from === "nodes" && nodes?.length ? current.filter((c) => !wanted.includes(c)) : [];
  return { role, ...(id ? { id } : {}), key: !set(env, role.env), allow: wanted.filter((c) => !current.includes(c)), disallow };
}

interface Policy { id: string; name: string; policy_document?: { Statement?: { Action?: string[] }[] } }

/**
 * What the policy stardust made for a user lacks of what the spec needs now. Only adds: an action the
 * person gave it by hand stays. Undefined when it lacks nothing, or the policy is not one stardust made.
 */
function policyGap(role: Role, policies: Policy[]): UserPlan["policy"] {
  const policy = policies.find((p) => p.name === role.user);
  if (!policy) return undefined;
  const has = (policy.policy_document?.Statement ?? []).flatMap((s) => s.Action ?? []);
  const gains = role.permissions.filter((p) => actionsFor([p]).some((a) => !has.includes(a)));
  return gains.length ? { id: policy.id, actions: [...new Set([...has, ...actionsFor(role.permissions)])], gains } : undefined;
}

const listPolicies = async (call: Call): Promise<Policy[]> => (await call<{ policies?: Policy[] } | undefined>("GET", "/policies?per_page=500"))?.policies ?? [];

/** A user that exists, with what its policy lacks; a new one gets its whole policy when created. */
function withPolicy(planned: UserPlan, policies: Policy[]): UserPlan {
  const gap = planned.id ? policyGap(planned.role, policies) : undefined;
  return gap ? { ...planned, policy: gap } : planned;
}

/** Says what setup would create or change, reading only. `nodes` lists the addresses of the cluster's nodes, when it answers. */
export async function planVultrSetup(spec: Holder, env: Env = process.env, request: Request = fetch, nodes: () => Promise<string[] | undefined> = async () => undefined): Promise<VultrSetupPlan> {
  const list = roles(spec);
  if (!list.length) return { users: [], notes: [`'${spec.name}' is not on Vultr: nothing to create.`] };
  if (isWitness(spec) && !spec.adminCidrs) throw new SpecError(`Add adminCidrs to the witness spec: the addresses this computer calls Vultr from (all of them if its connection leaves by several). A new Vultr user allows no address, so without them its key would be refused.`);
  const call = setupCall(env, request);
  const users = (await call<{ users?: { id: string; name: string }[] }>("GET", "/users?per_page=500")).users ?? [];
  const addresses = list.some((r) => r.from === "nodes") ? await nodes() : [];
  const policies = await listPolicies(call);
  const plans: UserPlan[] = [];
  const notes: string[] = [];
  for (const role of list) {
    const p = withPolicy(await planRole(call, spec, role, env, users, addresses), policies);
    if (set(env, role.env) && !p.id) {
      notes.push(`${role.env} is already set, and its user is not one stardust made (${role.user}): it is left as it is.`);
      continue;
    }
    plans.push(p);
  }
  if (addresses === undefined && list.some((r) => r.from === "nodes")) notes.push("The cluster does not answer (or is not created yet), so the addresses of its nodes are not known: run this again after apply to allow them.");
  return { users: plans, notes };
}

export function describeVultrSetup(spec: Holder, plan: VultrSetupPlan): string[] {
  const lines = [`Vultr users of '${spec.name}':`];
  for (const u of plan.users) {
    const what = !u.id ? `Creates the service user ${u.role.user}, with a policy of only ${u.role.permissions.join(", ")}, and its key (${u.role.env})` : u.key ? `Creates a key (${u.role.env}) for the existing user ${u.role.user}` : `User ${u.role.user}: kept`;
    const allow = u.allow.length ? `; allows ${u.allow.join(", ")}` : "";
    const disallow = u.disallow.length ? `; stops allowing ${u.disallow.join(", ")} (no longer a node)` : "";
    const policy = u.policy ? `; its policy gains ${u.policy.gains.join(", ")}, which the spec needs now` : "";
    lines.push(`- ${what}${policy}${allow}${disallow}.`);
  }
  const changes = plan.users.filter((u) => !u.id || u.key || u.policy || u.allow.length || u.disallow.length);
  if (!changes.length) lines.push("- Nothing to change.");
  return [...lines, ...plan.notes];
}

/** The id of what Vultr returns, in the shapes its API uses (`{ user: { id } }` or `{ id }`). */
const idOf = (r: unknown, key: string): string => {
  const o = r as Record<string, { id?: string } | string | undefined>;
  const inner = o[key];
  const id = typeof inner === "object" ? inner?.id : (o.id as string | undefined);
  if (!id) throw new SpecError(`Vultr returned no id for the new ${key}.`);
  return id;
};

/** The key Vultr returns once, in the shapes it may take. */
const keyOf = (r: unknown): string | undefined => {
  const o = r as { api_key?: string | { api_key?: string; key?: string }; key?: string; user?: { api_key?: string } };
  const k = typeof o.api_key === "string" ? o.api_key : o.api_key?.api_key ?? o.api_key?.key ?? o.key ?? o.user?.api_key;
  return k || undefined;
};

async function createUser(call: Call, role: Role): Promise<{ id: string; key?: string }> {
  const created = await call<unknown>("POST", "/users", {
    name: role.user,
    email: `${role.user}@stardust.invalid`,
    // Never used: a service user only calls the API. Vultr may still ask for one.
    password: `${randomBytes(24).toString("base64url")}aA1!`,
    service_user: true,
    api_enabled: true,
  });
  const id = idOf(created, "user");
  const policy = await call<unknown>("POST", "/policies", {
    name: role.user,
    description: `Made by stardust for ${role.env} of this cluster.`,
    policy_document: { Version: POLICY_VERSION, Statement: [{ Effect: "Allow", Action: actionsFor(role.permissions), Resource: "*" }] },
  });
  await call("POST", `/policies/${idOf(policy, "policy")}/users/${id}`);
  const key = keyOf(created);
  return key ? { id, key } : { id };
}

/** One user: created with its policy if missing, a key if its variable is not set, and its Access Control in step. */
async function applyUser(call: Call, u: UserPlan, lines: string[]): Promise<string | undefined> {
  let id = u.id;
  let key: string | undefined;
  if (!id) {
    ({ id, key } = await createUser(call, u.role));
    lines.push(`Created the user ${u.role.user} and its policy.`);
  }
  if (u.key && !key) key = keyOf(await call<unknown>("POST", `/users/${id}/apikeys`, { name: "stardust", expire: false }));
  if (u.key && !key) throw new SpecError(`Vultr created no key for ${u.role.user}: create one in its panel and enter it with credentials.`);
  await growPolicy(call, u, lines);
  await setAccess(call, id, u, lines);
  return key;
}

/** Adds to the policy of a user what the plan said it lacks. */
async function growPolicy(call: Call, u: UserPlan, lines: string[]): Promise<void> {
  if (!u.policy) return;
  await call("PUT", `/policies/${u.policy.id}`, { name: u.role.user, description: `Made by stardust for ${u.role.env} of this cluster.`, policy_document: { Version: POLICY_VERSION, Statement: [{ Effect: "Allow", Action: u.policy.actions, Resource: "*" }] } });
  lines.push(`Policy of ${u.role.user}: now also ${u.policy.gains.join(", ")}.`);
}

/** Leaves the Access Control of a user as the plan said. */
async function setAccess(call: Call, id: string, u: UserPlan, lines: string[]): Promise<void> {
  for (const c of u.allow) await call("POST", `/users/${id}/ip-whitelist`, subnetOf(c));
  for (const c of u.disallow) await call("DELETE", `/users/${id}/ip-whitelist`, subnetOf(c));
  const changes = [...u.allow.map((a) => `+${a}`), ...u.disallow.map((a) => `-${a}`)];
  if (changes.length) lines.push(`Access Control of ${u.role.user}: ${changes.join(" ")}.`);
}

/** Creates or changes what planVultrSetup said and returns the keys to keep. The caller saves them; they are never printed. */
export async function runVultrSetup(spec: Holder, env: Env = process.env, request: Request = fetch, nodes?: () => Promise<string[] | undefined>, opts: { onlyAccess?: boolean } = {}): Promise<{ values: Record<string, string>; lines: string[] }> {
  const call = setupCall(env, request);
  const plan = await planVultrSetup(spec, env, request, nodes);
  const values: Record<string, string> = {};
  const lines: string[] = [];
  // Only Access Control: never a user or a key the person did not see in a plan.
  const users = opts.onlyAccess ? plan.users.filter((u) => u.id && !u.key).map(({ policy: _unseen, ...u }) => u) : plan.users;
  for (const u of users) {
    const key = await applyUser(call, u, lines);
    if (key) values[u.role.env] = key;
  }
  return { values, lines };
}

/** The addresses the nodes call Vultr from, or undefined when the cluster does not answer. */
export async function nodeAddresses(run: (args: string[]) => Promise<string>): Promise<string[] | undefined> {
  const jsonpath = 'jsonpath={.items[*].status.addresses[?(@.type=="InternalIP")].address}';
  // Only the control plane: the autoscaler and the disk controller, the parts that call Vultr, run there
  // (autoscaler.ts, storage.ts), so the nodes the autoscaler adds and removes never need to be allowed.
  const out = await run(["get", "nodes", "-l", "node-role.kubernetes.io/control-plane", "-o", jsonpath, "--request-timeout=20s"]).catch(() => undefined);
  const list = out?.split(/\s+/).filter(Boolean).sort();
  return list?.length ? list : undefined;
}

/** The nodes of the cluster deployed from this folder. */
export const clusterNodes = (spec: Spec) => nodeAddresses((args) => kubectl(workdir(spec), args));

/** The nodes' addresses of a cluster; a witness has none that call Vultr. */
export const holderNodes = (h: Holder): (() => Promise<string[] | undefined>) => ("pools" in h ? () => clusterNodes(h) : async () => undefined);

/** The control plane nodes the spec asks for: a new node takes a while to register after its machine is there. */
const expectedNodes = (spec: Spec) => spec.controlPlane.count;

/** Asks for the nodes until all the spec's are there, or the tries run out; then answers with the ones there are. */
async function awaitedNodes(spec: Spec, run: (args: string[]) => Promise<string>, wait: { tries: number; ms: number }): Promise<string[] | undefined> {
  let found: string[] | undefined;
  for (let i = 0; i < wait.tries; i++) {
    found = await nodeAddresses(run);
    if ((found?.length ?? 0) >= expectedNodes(spec)) break;
    if (i < wait.tries - 1) await new Promise((r) => setTimeout(r, wait.ms));
  }
  return found;
}

const RUN_SETUP = "Run vultr-setup (vultr_setup_plan) once the nodes are Ready: until then their disks and the autoscaler are refused by Vultr.";

/**
 * After apply: lets the new nodes call Vultr with the keys stardust made, when the setup key is at hand.
 * Only Access Control: it never creates a user or a key without the person seeing a plan. Never throws.
 */
export async function allowNodes(spec: Spec, run: (args: string[]) => Promise<string>, env: Env = process.env, request: Request = fetch, wait = { tries: 18, ms: 10_000 }): Promise<string[]> {
  if (spec.provider !== "vultr" || !env[VULTR_SETUP.env]?.trim()) return [];
  try {
    const nodes = await awaitedNodes(spec, run, wait);
    // Nothing allowed is not "everything allowed": say it, or the disks fail later with no word of why.
    if (!nodes) return [`Warning: the nodes have not joined the cluster yet, so Vultr's Access Control does not allow them. ${RUN_SETUP}`];
    const { lines } = await runVultrSetup(spec, env, request, async () => nodes, { onlyAccess: true });
    const said = lines.length ? lines : ["Vultr: Access Control already allows every node."];
    const missing = expectedNodes(spec) - nodes.length;
    return missing > 0 ? [...said, `Warning: ${missing} of the ${expectedNodes(spec)} control plane nodes had not joined the cluster and are not allowed yet. ${RUN_SETUP}`] : said;
  } catch (err) {
    return [`Warning: could not allow the nodes in Vultr's Access Control (${(err as Error).message.split("\n")[0]}). Run vultr-setup (vultr_setup_plan) to do it.`];
  }
}
