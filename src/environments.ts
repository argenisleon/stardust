import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { readSecretsFile, secretNames } from "./secrets.js";
import { domainsOf, parseSpec, SpecError, type App, type Spec } from "./spec.js";

/**
 * Environments of the same system (test, production): each is a cluster of its own, with its spec in a
 * folder of its own, so its secrets files, its state and its workflow never mix with another's
 * (docs/environments.md). This creates one from another and says how two differ.
 */

export interface NewEnvironment {
  /** Name of the new cluster. */
  name: string;
  /** Folder of the new spec; its file is named as the source's. */
  folder: string;
  /** The Infisical environment of its tokens and of the variables of its apps. */
  infisicalEnvironment?: string;
  /** The domain or domains of each app that has any, by the name of the app; the first is its main one. */
  domains?: Record<string, string | string[]>;
}

const exists = (file: string) => access(file).then(() => true, () => false);
const list = (items: string[]) => items.join(", ");
/** The domains given for an app, as a list. */
const givenFor = (o: NewEnvironment, app: string): string[] => [o.domains?.[app] ?? []].flat().filter(Boolean);

/** Why the new environment cannot take its domains from what was given, or undefined. */
function domainsProblem(source: Spec, o: NewEnvironment): string | undefined {
  const withDomain = (source.apps ?? []).filter((a) => domainsOf(a).length > 0);
  const unknown = Object.keys(o.domains ?? {}).filter((n) => !withDomain.some((a) => a.name === n));
  if (unknown.length) return `domains names ${list(unknown)}, which ${unknown.length > 1 ? "are not apps" : "is not an app"} of '${source.name}' with a domain. Its apps with one: ${list(withDomain.map((a) => a.name)) || "none"}.`;
  const missing = withDomain.filter((a) => !givenFor(o, a.name).length);
  if (missing.length) return `Give the domain of ${list(missing.map((a) => `${a.name} (${list(domainsOf(a))} in '${source.name}')`))} in '${o.name}': two clusters cannot answer for the same one.`;
  const kept = withDomain.flatMap((a) => givenFor(o, a.name).filter((d) => domainsOf(a).includes(d)).map((d) => `${a.name} (${d})`));
  if (kept.length) return `${list(kept)} would keep the domain of '${source.name}'. Give ${kept.length > 1 ? "them others" : "it another"}.`;
  return undefined;
}

/** Writes the domains given for an app: `domain` when it is one, `domains` when several. */
function setDomains(doc: YAML.Document, i: number, hosts: string[]): void {
  const [one, other] = hosts.length === 1 ? ["domain", "domains"] : ["domains", "domain"];
  doc.deleteIn(["apps", i, other]);
  doc.setIn(["apps", i, one], hosts.length === 1 ? hosts[0] : doc.createNode(hosts, { flow: true }));
}

/** Why the new environment cannot be created as asked, or undefined. */
function problem(source: Spec, sourceFile: string, target: string, o: NewEnvironment): string | undefined {
  if (o.name === source.name) return `The new environment needs a name of its own: '${source.name}' is the one of ${sourceFile}.`;
  if (path.dirname(target) === path.dirname(sourceFile)) return `Give the new environment a folder of its own, such as ../${o.name}: in the folder of '${source.name}' they would share its secrets files.`;
  const named = source.credentials?.infisical;
  if (named && !o.infisicalEnvironment) return `'${source.name}' takes its tokens from the Infisical environment '${named}'. Give the one of '${o.name}' (infisicalEnvironment), so it has tokens of its own.`;
  if (named && named === o.infisicalEnvironment) return `'${source.name}' already takes its tokens from the Infisical environment '${named}'. Give '${o.name}' another, so the tokens of one are never used on the other.`;
  return domainsProblem(source, o);
}

/** A path of the spec to another spec, written from the new folder so it reaches the same file. */
const rebased = (p: string, from: string, to: string) => path.relative(to, path.resolve(from, p)).split(path.sep).join("/");

/** The copy of the document for the new environment, and what was changed in it. */
function adapt(doc: YAML.Document, source: Spec, from: string, to: string, o: NewEnvironment): string[] {
  const changed = [`name: ${o.name}`];
  doc.set("name", o.name);
  if (o.infisicalEnvironment) {
    doc.setIn(["credentials", "infisical"], o.infisicalEnvironment);
    changed.push(`its tokens are read from the Infisical environment '${o.infisicalEnvironment}'`);
  }
  (source.apps ?? []).forEach((app, i) => {
    if (domainsOf(app).length) {
      setDomains(doc, i, givenFor(o, app.name));
      changed.push(`${app.name} answers at ${list(givenFor(o, app.name))}`);
    }
    if (app.infisical && o.infisicalEnvironment) {
      doc.setIn(["apps", i, "infisical", "environment"], o.infisicalEnvironment);
      changed.push(`${app.name} reads its variables from the Infisical environment '${o.infisicalEnvironment}' of its project`);
    }
  });
  if (source.standby) {
    doc.delete("standby");
    changed.push(`the standby section was left out: '${o.name}' is a cluster of its own, not a copy that follows another`);
  }
  if (source.pair) {
    doc.delete("pair");
    changed.push(`the pair section was left out: '${o.name}' is a cluster of its own, with its own databases`);
  }
  for (const at of [["platform", "telemetry", "witness"], ["monitor", "witness"]]) {
    const value = doc.getIn(at);
    if (typeof value !== "string" || from === to) continue;
    doc.setIn(at, rebased(value, from, to));
    changed.push(`${at.join(".")} points to the same witness, ${rebased(value, from, to)}`);
  }
  return changed;
}

const tagOf = (image: string) => (image.includes("@") ? "" : (/:([^:/]+)$/.exec(image)?.[1] ?? "latest"));
/** A tag the workflow of the app never moves: the commit it was built from. */
const pinned = (image: string) => image.includes("@") || /^[0-9a-f]{40}$/.test(tagOf(image));

/** What the machines and the platform of a spec are, in a line each, for the user to say what the new environment needs. */
function sizes(spec: Spec): string[] {
  const p = spec.platform;
  return [
    `control plane: ${spec.controlPlane.count} × ${spec.controlPlane.size}`,
    ...spec.pools.map((pool) => `pool ${pool.name}: ${pool.count} × ${pool.size}${pool.autoscale ? `, autoscaling ${pool.autoscale.min} to ${pool.autoscale.max}` : ""}`),
    ...(p?.postgres ?? []).map((d) => `PostgreSQL ${d.name}: ${d.instances} instance(s) of ${d.size} GiB`),
    ...(p?.mysql ?? []).map((d) => `MySQL ${d.name}: ${d.size} GiB`),
    ...(p?.redis ?? []).map((d) => `Redis ${d.name}: ${d.memory}`),
    ...(spec.apps ?? []).map((a) => `app ${a.name}: ${a.autoscale ? `${a.autoscale.min} to ${a.autoscale.max} replicas` : `${a.replicas ?? 1} replica(s)`}, ${a.cpu} CPU, ${a.memory}`),
  ];
}

interface Made {
  source: Spec;
  created: Spec;
  sourceFile: string;
  target: string;
  o: NewEnvironment;
}

/** The secrets files of the new environment, which are never copied, with the names the source holds in each. */
async function secretsTodo(m: Made): Promise<string[]> {
  const files = [...new Set((m.created.apps ?? []).flatMap((a) => (a.secrets ? [a.secrets] : [])))];
  return Promise.all(files.map(async (file) => {
    const text = await readSecretsFile(path.resolve(path.dirname(m.sourceFile), file));
    const held = text === undefined ? "" : `; in '${m.source.name}' it holds ${list(secretNames(text, file))}`;
    return `Secret variables: ${file} does not exist in the new folder${held}. The user enters their values for '${m.o.name}' with app_secrets_edit (specFile ${m.target}, like ${m.sourceFile}), which lists them. Never copy the file of '${m.source.name}': production gets keys of its own.`;
  }));
}

/** What the apps of the new environment still take from the same place as the source's. */
function appsTodo(m: Made): string[] {
  const apps = m.created.apps ?? [];
  const sameVariables = apps.filter((a) => a.infisical && !m.o.infisicalEnvironment).map((a) => a.name);
  const moving = apps.filter((a) => !pinned(a.image)).map((a) => `${a.name} (${a.image})`);
  return [
    sameVariables.length ? `Variables in Infisical: ${list(sameVariables)} would read the same ones as in '${m.source.name}'. Give each app another environment or folder in the spec.` : "",
    moving.length ? `Images: ${list(moving)} would follow the same tag as in '${m.source.name}', so every push would reach both at once. To decide what reaches '${m.o.name}', give each app the tag of the commit that was tested (the workflow of the app pushes one per commit) and change it in a pull request to promote a version.` : "",
  ].filter(Boolean);
}

/** What the platform and the firewall of the new environment need looked at. */
function platformTodo(m: Made): string[] {
  const p = m.created.platform;
  const databases = (p?.postgres.length ?? 0) + (p?.mysql.length ?? 0);
  return [
    databases ? `Databases start empty in '${m.o.name}'. To bring data, restore a copy of another cluster (database_restore_plan with fromCluster).` : "",
    m.created.inbound?.length ? `inbound was copied: check those ports and addresses are also meant for '${m.o.name}'.` : "",
  ].filter(Boolean);
}

/** What is left for the user and the agent after the spec is written. */
async function pending(m: Made): Promise<string[]> {
  const where = m.o.infisicalEnvironment ? ` (or save them in the Infisical environment '${m.o.infisicalEnvironment}')` : "";
  return [
    ...(await secretsTodo(m)),
    ...appsTodo(m),
    ...platformTodo(m),
    `Credentials: '${m.o.name}' needs its own. Call requirements to see which it lacks, then credentials${where}. Use tokens made for it, not the ones of '${m.source.name}'.`,
    `Then plan and apply as for any new cluster, and deploy_workflow once it runs if the team deploys from GitHub.`,
  ];
}

/**
 * Writes the spec of a new environment from the one of another: the same cluster with another name, in
 * a folder of its own. Refuses what would make them share something (name, folder, domains, tokens),
 * and returns what is left to decide. Creates nothing in any provider.
 */
export async function newEnvironment(sourceFile: string, o: NewEnvironment): Promise<{ file: string; text: string }> {
  const from = path.resolve(sourceFile);
  const text = await readFile(from, "utf8");
  const source = parseSpec(text);
  const target = path.resolve(o.folder, path.basename(from));
  const why = problem(source, from, target, o);
  if (why) throw new SpecError(why);
  if (await exists(target)) throw new SpecError(`${target} already exists. Choose another folder, or change that spec directly.`);
  const doc = YAML.parseDocument(text);
  const changed = adapt(doc, source, path.dirname(from), path.dirname(target), o);
  const created = parseSpec(doc.toString());
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, doc.toString(), { flag: "wx" });
  const todo = await pending({ source, created, sourceFile: from, target, o });
  return {
    file: target,
    text: [
      `Wrote ${target}: the environment '${o.name}', copied from '${source.name}' (${from}). Nothing was created in any provider.`,
      "## Changed from the copy", ...changed.map((c) => `- ${c}`),
      `## The same as '${source.name}': ask the user what '${o.name}' needs, and change the file`, ...sizes(created).map((s) => `- ${s}`),
      "## Left to do", ...todo.map((t, i) => `${i + 1}. ${t}`),
    ].join("\n"),
  };
}

// ---- comparing two environments -------------------------------------------------

interface Named {
  name: string;
}
// SAFETY: a user-defined guard; it only tells an object with a name from anything else.
const isNamed = (v: unknown): v is Named => typeof v === "object" && v !== null && "name" in v;

/** A list of the spec: its items by their name when they have one, else the list as one value. */
function flattenList(value: unknown[], at: string, out: Map<string, string>, items: Set<string>): void {
  if (!value.length || !value.every(isNamed)) return void out.set(at, JSON.stringify(value));
  for (const { name, ...rest } of value) {
    items.add(`${at}.${name}`);
    flatten(rest, `${at}.${name}`, out, items);
  }
}

/** Every value of a spec by its path, with the items of a list by their name, and the paths of those items. */
function flatten(value: unknown, at: string, out: Map<string, string>, items: Set<string>): void {
  if (Array.isArray(value)) return flattenList(value, at, out, items);
  if (typeof value !== "object" || value === null) return void (value !== undefined && out.set(at, String(value)));
  for (const [k, v] of Object.entries(value)) flatten(v, at ? `${at}.${k}` : k, out, items);
}

function flat(spec: Spec): { values: Map<string, string>; items: Set<string> } {
  const values = new Map<string, string>();
  const items = new Set<string>();
  const { name: _name, ...rest } = spec;
  flatten(rest, "", values, items);
  return { values, items };
}

/** How the specs differ: what only one has, and each value that is not the same. */
function specDifferences(a: Spec, b: Spec): string[] {
  const fa = flat(a);
  const fb = flat(b);
  const onlyA = [...fa.items].filter((i) => !fb.items.has(i));
  const onlyB = [...fb.items].filter((i) => !fa.items.has(i));
  const inside = (key: string, of: string[]) => of.some((i) => key === i || key.startsWith(`${i}.`));
  const lines = [...onlyA.map((i) => `only '${a.name}' has ${i}`), ...onlyB.map((i) => `only '${b.name}' has ${i}`)];
  for (const key of [...new Set([...fa.values.keys(), ...fb.values.keys()])].sort()) {
    if (inside(key, onlyA) || inside(key, onlyB)) continue;
    const [va, vb] = [fa.values.get(key), fb.values.get(key)];
    if (va !== vb) lines.push(`${key}: ${va ?? "(not set)"} in '${a.name}', ${vb ?? "(not set)"} in '${b.name}'`);
  }
  return lines;
}

/** Reads the names of the variables an app keeps in Infisical; replaced by a fake in tests. */
export type InfisicalNames = (source: NonNullable<App["infisical"]>) => Promise<string[]>;

const namesInInfisical: InfisicalNames = async (source) => Object.keys((await (await import("./infisical.js")).infisicalVars(source)).vars);

/** The names of the secret variables of an app (never the values), or why they could not be read. */
async function variablesOf(app: App, baseDir: string, infisical: InfisicalNames): Promise<{ names: string[]; note?: string }> {
  const names: string[] = [];
  const notes: string[] = [];
  if (app.secrets) {
    const text = await readSecretsFile(path.resolve(baseDir, app.secrets));
    if (text === undefined) notes.push(`${app.secrets} does not exist yet`);
    else names.push(...secretNames(text, app.secrets));
  }
  if (app.infisical) {
    try {
      names.push(...(await infisical(app.infisical)));
    } catch (err) {
      notes.push((err as Error).message.split("\n")[0]!);
    }
  }
  return { names: [...new Set(names)].sort(), ...(notes.length ? { note: notes.join("; ") } : {}) };
}

interface Side {
  spec: Spec;
  baseDir: string;
}

/** The apps both specs have, in pairs. */
const inBoth = (a: Spec, b: Spec): [App, App][] => (a.apps ?? []).flatMap((x) => (b.apps ?? []).filter((y) => y.name === x.name).map((y): [App, App] => [x, y]));
const hasVariables = (app: App) => !!app.secrets || !!app.infisical;
/** The names one app holds that the other neither holds nor sets in its plain env. */
const lacking = (held: string[], other: string[], app: App) => held.filter((n) => !other.includes(n) && !(n in app.env));

async function variableDifferences(a: Side, b: Side, infisical: InfisicalNames): Promise<string[]> {
  const lines: string[] = [];
  for (const [appA, appB] of inBoth(a.spec, b.spec).filter(([x, y]) => hasVariables(x) || hasVariables(y))) {
    const [va, vb] = [await variablesOf(appA, a.baseDir, infisical), await variablesOf(appB, b.baseDir, infisical)];
    const [lacksB, lacksA] = [lacking(va.names, vb.names, appB), lacking(vb.names, va.names, appA)];
    const parts = [
      lacksB.length ? `'${b.spec.name}' lacks ${list(lacksB)}` : "",
      lacksA.length ? `'${a.spec.name}' lacks ${list(lacksA)}` : "",
      va.note ? `in '${a.spec.name}', ${va.note}` : "",
      vb.note ? `in '${b.spec.name}', ${vb.note}` : "",
    ].filter(Boolean);
    lines.push(`${appA.name}: ${parts.join("; ") || `the same ${va.names.length} name(s) in both`}.`);
  }
  return lines;
}

const sameSource = (a: App, b: App) => !!a.infisical && !!b.infisical && a.infisical.project === b.infisical.project && a.infisical.environment === b.infisical.environment && a.infisical.path === b.infisical.path;
const sameDomains = (a: App, b: App) => domainsOf(a).filter((d) => domainsOf(b).includes(d));
const sameMovingImage = (a: App, b: App) => a.image === b.image && !pinned(a.image);

/** What an app has the same in both environments and should not. */
function sharedByApp(a: App, b: App): string[] {
  const domains = sameDomains(a, b);
  return [
    domains.length ? `${a.name} has the domain${domains.length > 1 ? "s" : ""} ${list(domains)} in both: only one cluster can answer for each.` : "",
    sameSource(a, b) ? `${a.name} reads the same variables in Infisical in both (environment '${a.infisical?.environment}').` : "",
    sameMovingImage(a, b) ? `${a.name} runs ${a.image} in both: if that tag moves with each push, every push reaches both at once. Give one the tag of a commit to promote versions on purpose.` : "",
  ].filter(Boolean);
}

/** What both environments use at once and should each have of their own. */
function shared(a: Spec, b: Spec): string[] {
  const tokens = a.credentials?.infisical;
  const sameTokens = !!tokens && tokens === b.credentials?.infisical;
  return [
    ...(sameTokens ? [`Both take their tokens from the Infisical environment '${tokens}': give each its own (credentials.infisical).`] : []),
    ...inBoth(a, b).flatMap(([x, y]) => sharedByApp(x, y)),
  ];
}

/** How two environments differ: their specs, the names of their secret variables, and what they share by mistake. Reads only. */
export async function diffEnvironments(fileA: string, fileB: string, infisical: InfisicalNames = namesInInfisical): Promise<string> {
  const read = async (file: string): Promise<Side> => {
    const full = path.resolve(file);
    return { spec: parseSpec(await readFile(full, "utf8")), baseDir: path.dirname(full) };
  };
  const [a, b] = [await read(fileA), await read(fileB)];
  const section = (title: string, lines: string[], none: string) => [title, ...(lines.length ? lines.map((l) => `- ${l}`) : [`- ${none}`])];
  return [
    `Comparing '${a.spec.name}' (${fileA}) with '${b.spec.name}' (${fileB}).`,
    ...section("## Differences in the spec", specDifferences(a.spec, b.spec), "none besides the name"),
    ...section("## Secret variables of the apps (names only)", await variableDifferences(a, b, infisical), "no app of both has secret variables"),
    ...section("## Shared by both", shared(a.spec, b.spec), "nothing that each should have of its own"),
  ].join("\n");
}

// ---- the commands of the CLI -------------------------------------------------------

type Values = Record<string, string | boolean | string[] | undefined>;
const str = (v: Values[string]) => (typeof v === "string" ? v : undefined);

export const ENVIRONMENT_COMMANDS = new Set(["env-new", "env-diff"]);

/** --domain web=shop.example.com, once per app, or once per domain of an app; also web=shop.example.com,www.shop.example.com. */
function domainFlags(given: Values[string]): Record<string, string[]> {
  const pairs = (Array.isArray(given) ? given : []).map((d) => d.split("="));
  const bad = pairs.find((p) => p.length !== 2 || !p[0] || !p[1]);
  if (bad) throw new SpecError(`--domain must be <app>=<domain>, such as web=shop.example.com; got '${bad.join("=")}'.`);
  const out: Record<string, string[]> = {};
  for (const [app, hosts] of pairs) (out[app!] ??= []).push(...hosts!.split(",").map((h) => h.trim()).filter(Boolean));
  return out;
}

export async function runEnvironmentCommand(command: string, file: string, rest: string[], values: Values): Promise<void> {
  if (command === "env-diff") {
    if (!rest[0]) throw new SpecError("env-diff needs two specs: stardust env-diff <spec.yaml> <other spec.yaml>.");
    return void console.log(await diffEnvironments(file, rest[0]));
  }
  const [name, folder] = [str(values.name), str(values.folder)];
  if (!name || !folder) throw new SpecError("env-new needs --name <name of the new cluster> and --folder <its folder>.");
  console.log((await newEnvironment(file, { name, folder, infisicalEnvironment: str(values["infisical-env"]), domains: domainFlags(values.domain) })).text);
}
