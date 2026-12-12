import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { estimate } from "../cost.js";
import { stardustHome } from "../credentials.js";
import * as engine from "../engine.js";
import { googleToken, parseServiceAccount } from "../google.js";
import { decryptSecrets, PASSWORD_ENV, readSecretsFile } from "../secrets.js";
import { scanAccounts, type Account, type Found, type Scan } from "./providers.js";
import { discover } from "./discover.js";
import { readRegistry, registryFile, type Entry } from "./registry.js";

/**
 * inventory (docs/inventory.md): everything this computer deployed, from the list apply keeps (registry.ts),
 * each checked against its provider and whether it answers, with what it costs a month; and what stardust
 * made in the providers that is in no entry of the list, which is still billing (a test destroyed half way).
 * Only reads. It never deletes: it says what to do.
 */

type Env = Record<string, string | undefined>;
type Request = typeof fetch;

export interface InventoryOptions {
  /** Folders deployed from (their .stardust) to add to the list first: what was deployed before it existed. */
  folders?: string[];
  /** Do not ask the providers, only the list and whether each answers. */
  offline?: boolean;
  env?: Env;
  request?: Request;
  /** Whether a cluster's API answers, from its folder of state. */
  clusterAnswers?: (dir: string) => Promise<string>;
}

const TOKENS = { digitalocean: "DIGITALOCEAN_TOKEN", vultr: "VULTR_API_KEY", hetzner: "HCLOUD_TOKEN" } as const;

/** The provider tokens of a set of variables, and where they came from; a Google key that is refused is a note. */
async function accountsOf(values: Env, from: string, request: Request, notes: string[]): Promise<Account[]> {
  const accounts: Account[] = [];
  for (const [provider, name] of Object.entries(TOKENS) as [keyof typeof TOKENS, string][]) {
    const token = values[name]?.trim();
    if (token) accounts.push({ provider, token, from: [from] });
  }
  // AWS: the deploy key, as the one value <id>:<secret> the scanner reads.
  const awsId = values.AWS_ACCESS_KEY_ID?.trim();
  const awsSecret = values.AWS_SECRET_ACCESS_KEY?.trim();
  if (awsId && awsSecret) accounts.push({ provider: "aws", token: `${awsId}:${awsSecret}`, from: [from] });
  const key = values.GOOGLE_CREDENTIALS?.trim();
  const project = values.GOOGLE_PROJECT?.trim();
  if (key && project) {
    const parsed = parseServiceAccount(key);
    if (typeof parsed !== "string") {
      const token = await googleToken(parsed, request).catch(() => undefined);
      if (token) accounts.push({ provider: "gcp", token, project, from: [from] });
      else notes.push(`the Google key of ${from} (project ${project}) is refused, deleted perhaps: that project was not read with it.`);
    }
  }
  return accounts;
}

/**
 * Every account whose token this computer has: in the environment, and in each encrypted credentials file of
 * the stardust home (opened with STARDUST_SECRETS_PASSWORD), whether or not its cluster is still in the list.
 */
export async function collectAccounts(env: Env, request: Request): Promise<{ accounts: Account[]; notes: string[] }> {
  const notes: string[] = [];
  const all = [...(await accountsOf(env, "the environment", request, notes)), ...(await fileAccounts(env, request, notes))];
  return { accounts: once(all), notes };
}

/** The accounts of the encrypted credentials files; none, and a note, without the password. */
async function fileAccounts(env: Env, request: Request, notes: string[]): Promise<Account[]> {
  const dir = path.join(stardustHome(env), "credentials");
  const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".enc"));
  const password = env[PASSWORD_ENV] ?? "";
  if (files.length && password.length < 16) {
    notes.push(`${files.length} encrypted credentials file(s) in ${dir} were not opened: ${PASSWORD_ENV} is not set, so only the tokens in the environment were used.`);
    return [];
  }
  const all: Account[] = [];
  for (const f of files) {
    const text = await readSecretsFile(path.join(dir, f));
    const values = text ? (() => { try { return decryptSecrets(text, password, f); } catch { return undefined; } })() : {};
    if (!values) notes.push(`${f} does not open with this ${PASSWORD_ENV}; its tokens were not used.`);
    else all.push(...(await accountsOf(values, f.replace(/\.enc$/, ""), request, notes)));
  }
  return all;
}

/** Each token once, with every place it came from. */
function once(all: Account[]): Account[] {
  const byToken = new Map<string, Account>();
  for (const a of all) {
    const key = `${a.provider}:${a.project ?? ""}:${a.token}`;
    const known = byToken.get(key);
    if (known) known.from.push(...a.from);
    else byToken.set(key, { ...a, from: [...a.from] });
  }
  return [...byToken.values()];
}

/** The address and certificate of a witness from its state on disk, without running OpenTofu. */
async function witnessUrl(dir: string): Promise<{ url: string; ca: string } | undefined> {
  // SAFETY: OpenTofu's state file, whose outputs witness/compile.ts names.
  const state = JSON.parse(await readFile(path.join(dir, "terraform.tfstate"), "utf8").catch(() => "{}")) as { outputs?: { url?: { value: string }; ca?: { value: string } } };
  const url = state.outputs?.url?.value;
  const ca = state.outputs?.ca?.value;
  return url && ca ? { url, ca } : undefined;
}

const kubectlAnswers = async (dir: string): Promise<string> => (await engine.kubectlExec(dir, ["get", "--raw=/readyz", "--request-timeout=5s"])).trim();

interface Checked { entry: Entry; answers: string; monthly: Record<string, number> }

async function checkCluster(e: Entry, o: InventoryOptions): Promise<Checked> {
  const applied = await engine.loadApplied(e.workdir).catch(() => undefined);
  if (!applied) return { entry: e, answers: `no applied spec in ${e.workdir}: destroyed from another folder, or the folder moved`, monthly: e.monthly };
  const ask = o.clusterAnswers ?? kubectlAnswers;
  const answers = await ask(e.workdir).then((r) => (r === "ok" ? "answers (API /readyz ok)" : `API says: ${r.slice(0, 80)}`), (err: Error) => `does not answer (${(err.message.split("\n").find((l) => l.trim()) ?? "no answer").slice(0, 120)})`);
  return { entry: e, answers, monthly: estimate(applied).totals };
}

async function checkWitness(e: Entry, request: Request): Promise<Checked> {
  const at = await witnessUrl(e.workdir);
  if (!at) return { entry: e, answers: `no address in its state (${e.workdir})`, monthly: e.monthly };
  const answers = await request(`${at.url}/health`, { tls: { ca: at.ca }, signal: AbortSignal.timeout(5_000) } as RequestInit)
    .then((r) => (r.ok ? `answers (${at.url}/health)` : `answers HTTP ${r.status} at ${at.url}`), (err: Error) => `does not answer at ${at.url} (${err.message.slice(0, 80)})`);
  return { entry: e, answers, monthly: e.monthly };
}

function checkEntry(e: Entry, o: InventoryOptions, request: Request): Promise<Checked> {
  if (e.kind === "cluster") return checkCluster(e, o);
  if (e.kind === "witness") return checkWitness(e, request);
  return Promise.resolve({ entry: e, answers: "images kept in the account (not asked)", monthly: e.monthly });
}

const money = (m: Record<string, number>): string => Object.entries(m).map(([c, v]) => `${v.toFixed(2)} ${c}`).join(" + ") || "unknown";
const add = (to: Record<string, number>, m: Record<string, number>) => {
  for (const [c, v] of Object.entries(m)) to[c] = Math.round(((to[c] ?? 0) + v) * 100) / 100;
};

/** Of an entry: whether its provider holds it, from what was found there. */
function presence(e: Entry, scan: Scan | undefined): string {
  if (!scan) return "";
  const mine = scan.found.filter((f) => f.provider === e.provider && f.owner.kind === e.kind && f.owner.name === e.name);
  if (mine.length) return `; in ${e.provider}: ${mine.length} resource(s)`;
  const machines = { digitalocean: "droplets", vultr: "instances", hetzner: "servers", gcp: "instances", aws: "instances" }[e.provider];
  if (!scan.read.has(`${e.provider}:${machines}`)) return `; not checked in ${e.provider} (no token of that account here)`;
  return e.kind === "cache" ? "" : `; GONE: nothing of it found in ${e.provider}`;
}

function entryLines(c: Checked, scan: Scan | undefined): string[] {
  const e = c.entry;
  return [
    `- ${e.kind} '${e.name}': ${e.provider} ${e.region}; ${c.answers}${presence(e, scan)}; about ${money(c.monthly)}/month`,
    `  spec: ${e.specFile ?? "(given as text; none on disk)"}; state: ${e.workdir}; last change ${e.changedAt.slice(0, 16).replace("T", " ")} UTC${e.witness ? `; sends telemetry and logs to witness '${e.witness.name}'` : ""}`,
  ];
}

const CONSOLES: Record<string, string> = {
  digitalocean: "the DigitalOcean console (Droplets, Networking > Load Balancers, Volumes, Backups & Snapshots > Custom Images)",
  vultr: "the Vultr console (Compute, Load Balancers, Block Storage)",
  hetzner: "the Hetzner Cloud console (Servers, Load Balancers)",
  gcp: "the Google Cloud console (Compute Engine: VM instances, Disks)",
  aws: "the AWS console (EC2: Instances, Elastic IPs, Volumes, Load Balancers; in each region, by the tag stardust-cluster)",
};

/** What stardust made that no entry of the list owns, grouped by owner. */
function leftovers(entries: Entry[], scan: Scan): { lines: string[]; monthly: Record<string, number> } {
  const owned = (f: Found) => entries.some((e) => e.provider === f.provider && e.kind === f.owner.kind && (e.name === f.owner.name || f.owner.name === "?"));
  const groups = new Map<string, Found[]>();
  for (const f of scan.found.filter((x) => !owned(x))) {
    const key = `${f.provider}|${f.owner.kind}|${f.owner.name}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const monthly: Record<string, number> = {};
  const lines: string[] = [];
  for (const [key, list] of groups) {
    const [provider, kind, name] = key.split("|") as [string, string, string];
    const cost: Record<string, number> = {};
    for (const f of list) if (f.monthly !== undefined) add(cost, { [f.currency]: f.monthly });
    add(monthly, cost);
    const who = name === "?" ? "a cache (Talos images named stardust-talos-*)" : `${kind} '${name}'`;
    lines.push(`- ${provider}, ${who}: about ${money(cost)}/month`, ...list.map((f) => `  - ${f.what}${f.monthly === undefined ? "" : `, ${f.monthly.toFixed(2)} ${f.currency}/month`}`));
    const how = kind === "cluster"
      ? `If its folder of state (.stardust/${name}) is on this computer, inventory with that folder (folders) adds it and destroy_plan with its spec deletes it; otherwise delete these in ${CONSOLES[provider]}.`
      : `If its folder of state is on this computer, inventory with that folder adds it and ${kind}_remove_plan with its spec deletes it; otherwise delete these in ${CONSOLES[provider]}.`;
    lines.push(`  What to do: ${how}`);
  }
  return { lines, monthly };
}

/** The whole report inventory returns. */
export async function inventory(o: InventoryOptions = {}): Promise<string> {
  const env = o.env ?? process.env;
  const request = o.request ?? fetch;
  const folders = [...new Set([process.cwd(), ...(o.folders ?? [])].map((f) => path.resolve(f)))];
  const added = (await Promise.all(folders.map((f) => discover(f, env)))).flat();
  const entries = await readRegistry(env);
  const checked = await Promise.all(entries.map((e) => checkEntry(e, o, request)));
  const { accounts, notes } = o.offline ? { accounts: [], notes: [] } : await collectAccounts(env, request);
  const scan = o.offline ? undefined : await scanAccounts(accounts, request);
  const total: Record<string, number> = {};
  for (const c of checked) add(total, c.monthly);
  const left = scan ? leftovers(entries, scan) : { lines: [], monthly: {} };
  add(total, left.monthly);
  return [
    `Deployed from this computer (${registryFile(env)}):`,
    ...(added.length ? [`(added now, found in ${folders.join(", ")}: ${added.map((e) => `${e.kind} '${e.name}'`).join(", ")})`] : []),
    ...(checked.length ? checked.flatMap((c) => entryLines(c, scan)) : ["- nothing. One deployed before the inventory existed is added with the folder it was deployed from (folders)."]),
    "",
    ...(scan
      ? [
          `Left over in the providers, still billing (made by stardust, in no entry above):${left.lines.length ? "" : " none found."}`,
          ...left.lines,
          "",
          `Accounts read: ${accounts.length ? accounts.map((a) => `${a.provider}${a.project ? ` ${a.project}` : ""} (token of ${a.from.slice(0, 3).join(", ")}${a.from.length > 3 ? ` and ${a.from.length - 3} more` : ""})`).join("; ") : "none: no provider token in the environment or in the credentials files"}.`,
          ...[...notes, ...scan.notes].map((n) => `Note: ${n}`),
        ]
      : ["The providers were not asked (offline)."]),
    "",
    `Total: about ${money(total)}/month${Object.keys(left.monthly).length ? `, of which ${money(left.monthly)} is left over` : ""}. Estimates from list prices; reserved addresses, snapshots, backups buckets and traffic are not counted.`,
  ].join("\n");
}
