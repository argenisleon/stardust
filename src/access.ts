import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import YAML from "yaml";
import { SpecError } from "./spec.js";

/**
 * Who may use the gateway (gateway.ts) and for what (docs/remote-access.md).
 *
 * The grants live in a file of the repository, stardust-access.yaml, so they are reviewed and changed with
 * a pull request like the specs, and git keeps who was given what. A grant keeps a hash of the token,
 * never the token: the token is 256 random bits, so its SHA-256 cannot be turned back into it.
 */

const ROLES = ["viewer", "deployer", "operator"] as const;
export type Role = (typeof ROLES)[number];
const rank = (r: Role): number => ROLES.indexOf(r);

export const ACCESS_FILE = "stardust-access.yaml";

export interface Grant {
  name: string;
  /** The public part of the token, to find its grant. */
  id: string;
  /** SHA-256 of the secret part, in hex. */
  hash: string;
  /** A role per cluster or witness name; "*" for every one. */
  roles: Record<string, Role>;
  /** The last day the token works (UTC), YYYY-MM-DD. */
  expires: string;
}

/**
 * The least role each tool needs through the gateway. "local" tools are never offered by it: they create
 * or delete machines, take over from another cluster, handle credentials, open pages on the user's
 * computer, or write files the repository should get through a pull request.
 */
export const TOOL_ACCESS: Record<string, Role | "local"> = {
  catalog: "viewer",
  validate: "viewer",
  diagram: "viewer",
  // It follows the paths in the specs to other specs, which may be of clusters the caller has no role on, and reads kubeconfigs with live.
  infra_map: "local",
  estimate: "viewer",
  scale: "viewer",
  environment_diff: "viewer",
  app_secrets: "viewer",
  apps_plan: "viewer",
  platform_plan: "viewer",
  database_backups: "viewer",
  database_restore_plan: "viewer",
  monitor_plan: "viewer",
  telemetry_query: "viewer",
  telemetry_logs: "viewer",
  status: "viewer",
  // Logs carry what the app writes (users' data, and secrets its redaction may not recognize): whoever deploys the app, not every viewer.
  app_logs: "deployer",
  logs: "deployer",
  // It reads this computer's list and every token kept on it: only its owner.
  inventory: "local",
  power_on_plan: "local",
  drift: "local",
  power_on: "local",
  backups_remove_plan: "local",
  backups_remove: "local",
  apps_apply: "deployer",
  database_backup: "deployer",
  platform_apply: "operator",
  database_restore: "operator",
  monitor_apply: "operator",
  requirements: "local",
  credentials: "local",
  check: "local",
  plan: "local",
  apply: "local",
  environment_new: "local",
  app_secrets_edit: "local",
  apps_workflow: "local",
  deploy_workflow: "local",
  cloudflare_setup_plan: "local",
  cloudflare_setup_apply: "local",
  spaces_setup_plan: "local",
  spaces_setup_apply: "local",
  gcp_setup_plan: "local",
  gcp_setup_apply: "local",
  vultr_setup_plan: "local",
  vultr_setup_apply: "local",
  failover_plan: "local",
  failover: "local",
  standby_ready: "local",
  activate_plan: "local",
  activate: "local",
  // A cache keeps its state on the computer it is created from, as a witness.
  cache_plan: "local",
  cache_apply: "local",
  cache_remove_plan: "local",
  cache_remove: "local",
  cache_fill: "local",
  witness_plan: "local",
  witness_apply: "local",
  witness_test: "local",
  witness_remove_plan: "local",
  witness_remove: "local",
  telemetry_open: "local",
  restore_state_plan: "local",
  restore_state: "local",
  destroy_plan: "local",
  destroy: "local",
  rollout_plan: "local",
  rollout_run: "local",
  access_list: "local",
  access_grant: "local",
  access_revoke: "local",
  access_second_person: "local",
};

const NAME = /^[a-z0-9][a-z0-9._@-]{0,62}$/i;
const TARGET = /^(\*|[a-z][a-z0-9-]{0,30})$/;
const TOKEN = /^sdt_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const today = (now: Date): string => now.toISOString().slice(0, 10);

/** Each text field of a grant, the pattern it must match, and what to say when it does not. */
const FIELDS: [keyof Grant, RegExp, string][] = [
  ["name", NAME, "name must be a short name, such as ana or ana@example.com"],
  ["id", /^[0-9a-f]{12}$/, "its id is not one stardust made"],
  ["hash", /^[0-9a-f]{64}$/, "its hash is not one stardust made"],
  ["expires", /^\d{4}-\d{2}-\d{2}$/, "expires must be a date, YYYY-MM-DD"],
];

function checkRoles(roles: unknown, who: string, bad: (what: string) => Error): Record<string, Role> {
  if (!roles || typeof roles !== "object" || !Object.keys(roles).length) throw bad(`'${who}' has no roles`);
  for (const [target, role] of Object.entries(roles)) {
    if (!TARGET.test(target)) throw bad(`'${target}' in the roles of '${who}' is not a cluster name nor *`);
    if (!ROLES.includes(role as Role)) throw bad(`the role of '${who}' on '${target}' must be one of ${ROLES.join(", ")}`);
  }
  return roles as Record<string, Role>;
}

function checkGrant(g: unknown, where: string): Grant {
  const o = (g ?? {}) as Record<string, unknown>;
  for (const [field, pattern, what] of FIELDS) {
    const value = o[field];
    if (typeof value !== "string" || !pattern.test(value)) throw new SpecError(`${where}${field === "name" ? "" : ` ('${String(o.name)}')`}: ${what}.`);
  }
  const roles = checkRoles(o.roles, String(o.name), (what) => new SpecError(`${where}: ${what}.`));
  return { name: o.name as string, id: o.id as string, hash: o.hash as string, roles, expires: o.expires as string };
}

/** The whole file: the grants, and the clusters where who applies through the gateway may not be who planned. */
export interface AccessFile {
  grants: Grant[];
  /** Cluster names, or "*" for every one. */
  secondPerson: string[];
}

function checkGrants(list: unknown, where: string): Grant[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new SpecError(`${where}: access must be a list.`);
  const grants = list.map((g, i) => checkGrant(g, `${where}, access[${i}]`));
  const names = grants.map((g) => g.name);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new SpecError(`${where}: '${twice}' is there twice.`);
  return grants;
}

function checkSecondPerson(list: unknown, where: string): string[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || !list.every((t) => typeof t === "string" && TARGET.test(t))) throw new SpecError(`${where}: secondPerson must be a list of cluster names, or [*].`);
  return list as string[];
}

export function parseAccessFile(text: string, where = ACCESS_FILE): AccessFile {
  const raw = (YAML.parse(text) ?? {}) as { access?: unknown; secondPerson?: unknown };
  return { grants: checkGrants(raw.access, where), secondPerson: checkSecondPerson(raw.secondPerson, where) };
}

export const parseAccess = (text: string, where = ACCESS_FILE): Grant[] => parseAccessFile(text, where).grants;

/** Whether, on this cluster, the one who applies a plan through the gateway must be someone else than who made it. */
export const needsSecondPerson = (file: AccessFile, target: string): boolean => file.secondPerson.includes(target) || file.secondPerson.includes("*");

const HEADER = `# Who may use the stardust gateway, and for what (docs/remote-access.md).
# Change it with 'stardust access' or the access_* tools, then commit it: the gateway reads it from the branch.
# Each hash is of a random token; the tokens themselves are never kept here.
`;

const stringifyAccess = (f: AccessFile): string => HEADER + YAML.stringify({ ...(f.secondPerson.length ? { secondPerson: f.secondPerson } : {}), access: f.grants });

export async function readAccessFile(file: string): Promise<AccessFile> {
  const text = await readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  return parseAccessFile(text, file);
}

export const readAccess = async (file: string): Promise<Grant[]> => (await readAccessFile(file)).grants;

/** The grant a token opens, while it has not expired; undefined for anything else. */
export function verifyToken(grants: Grant[], token: string, now = new Date()): Grant | undefined {
  const m = TOKEN.exec(token.trim());
  if (!m) return undefined;
  const grant = grants.find((g) => g.id === m[1]);
  if (!grant) return undefined;
  const ok = timingSafeEqual(Buffer.from(sha256(m[2]!), "hex"), Buffer.from(grant.hash, "hex"));
  return ok && today(now) <= grant.expires ? grant : undefined;
}

/** The role a grant has on a cluster or witness: its own, else the one for every name. */
export const roleOn = (grant: Grant, target: string): Role | undefined => grant.roles[target] ?? grant.roles["*"];

const highest = (grant: Grant): number => Math.max(...Object.values(grant.roles).map(rank));

/** The tools a grant is offered: the remote ones its highest role reaches. */
export function offeredTools(grant: Grant): Set<string> {
  return new Set(Object.entries(TOOL_ACCESS).filter(([, need]) => need !== "local" && rank(need) <= highest(grant)).map(([tool]) => tool));
}

/**
 * Why a grant may not call a tool on those clusters or witnesses, or undefined when it may. A tool with
 * no target (one that only reads the spec given as text) needs any role.
 */
export function refusal(grant: Grant, tool: string, targets: string[]): string | undefined {
  const need = TOOL_ACCESS[tool];
  if (!need || need === "local") return `${tool} is not offered through the gateway: it runs only on the owner's computer.`;
  for (const t of targets) {
    const has = roleOn(grant, t);
    if (!has || rank(has) < rank(need)) return `${tool} on '${t}' needs the role ${need}; the token of '${grant.name}' has ${has ? `the role ${has}` : "no role"} there. Ask the owner of the cluster for it.`;
  }
  return undefined;
}

export interface NewGrant { name: string; roles: Record<string, Role>; days?: number }

/** Adds a grant to the file and returns the token, which exists only in this answer. */
export async function grantAccess(file: string, g: NewGrant, now = new Date()): Promise<{ token: string; grant: Grant }> {
  const all = await readAccessFile(file);
  const { grants } = all;
  if (grants.some((x) => x.name === g.name)) throw new SpecError(`'${g.name}' already has a token in ${file}. To change it, revoke it and grant a new one.`);
  const days = g.days ?? 90;
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new SpecError("A token lasts from 1 to 366 days.");
  const id = randomBytes(6).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const grant = checkGrant({ name: g.name, id, hash: sha256(secret), roles: g.roles, expires: today(new Date(now.getTime() + days * 86_400_000)) }, file);
  await writeFile(file, stringifyAccess({ ...all, grants: [...grants, grant] }));
  return { token: `sdt_${id}_${secret}`, grant };
}

export async function revokeAccess(file: string, name: string): Promise<string> {
  const all = await readAccessFile(file);
  const { grants } = all;
  if (!grants.some((g) => g.name === name)) throw new SpecError(`${file} has no token of '${name}'. Its tokens: ${grants.map((g) => g.name).join(", ") || "none"}.`);
  await writeFile(file, stringifyAccess({ ...all, grants: grants.filter((g) => g.name !== name) }));
  return `Revoked the token of '${name}' in ${file}. It stops working when the gateway reads the branch with this change: commit and push it now.`;
}

const describeRoles = (g: Grant): string => Object.entries(g.roles).map(([t, r]) => `${r} on ${t === "*" ? "every cluster" : t}`).join(", ");

export function describeGrant(g: Grant, now = new Date()): string {
  return `${g.name}: ${describeRoles(g)}; ${today(now) <= g.expires ? `until ${g.expires}` : `expired on ${g.expires}`} (token sdt_${g.id}_…)`;
}

const onWhich = (targets: string[]): string => (targets.includes("*") ? "every cluster" : targets.join(", "));

export const describeSecondPerson = (f: AccessFile): string | undefined =>
  f.secondPerson.length ? `A second person applies on ${onWhich(f.secondPerson)}: there, who applies a plan through the gateway may not be who made it.` : undefined;

export async function listAccess(file: string, now = new Date()): Promise<string> {
  const all = await readAccessFile(file);
  const lines = all.grants.length ? all.grants.map((g) => describeGrant(g, now)) : [`${file} gives nobody access to the gateway.`];
  const policy = describeSecondPerson(all);
  return [...lines, ...(policy ? [policy] : [])].join("\n");
}

/** Turns on or off, for a cluster (or * for every one), that a plan made through the gateway is applied by someone else. */
export async function setSecondPerson(file: string, target: string, on: boolean): Promise<string> {
  if (!TARGET.test(target)) throw new SpecError(`'${target}' is not a cluster name nor *.`);
  const all = await readAccessFile(file);
  const secondPerson = on ? [...new Set([...all.secondPerson, target])] : all.secondPerson.filter((t) => t !== target);
  await writeFile(file, stringifyAccess({ ...all, secondPerson }));
  const where = onWhich([target]);
  const said = on ? `On ${where}, who applies a plan through the gateway must now be someone else than who made it.` : `On ${where}, who made a plan may apply it too.`;
  const still = !on && target !== "*" && secondPerson.includes("*") ? " But * still asks for a second person on every cluster." : "";
  return `${said}${still} Commit and push ${file}: the gateway reads it from its branch.`;
}

/** Roles written as <cluster>=<role>, such as shop-test=deployer or *=viewer. */
export function parseRoles(items: string[]): Record<string, Role> {
  const roles: Record<string, Role> = {};
  for (const item of items) {
    const [target, role] = item.split("=");
    if (!target || !role || !TARGET.test(target) || !ROLES.includes(role as Role)) throw new SpecError(`'${item}' is not <cluster>=<role> (roles: ${ROLES.join(", ")}; * for every cluster).`);
    roles[target] = role as Role;
  }
  if (!Object.keys(roles).length) throw new SpecError("Give at least one role: --role <cluster>=<role>.");
  return roles;
}
