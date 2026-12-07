import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { hasPassword } from "./credentials-page.js";
import { esc, page, passwordField, startLocalPage, type LocalPage } from "./local-page.js";
import { PASSWORD_ENV, readSecretsFile, secretNames, updateSecretsFile, type Change } from "./secrets.js";
import { SpecError, type App, type Spec } from "./spec.js";

/**
 * The secret variables of the apps, from the agent: which each app holds (names,
 * never values) and a page on this machine to change them. They live in the
 * encrypted file each app names in `secrets`, inside the repository, so they
 * travel with the spec (secrets.ts); the tokens of the cluster do not
 * (credentials.ts).
 */

type Env = Record<string, string | undefined>;

export interface AppSecrets {
  app: string;
  /** As the spec writes it, from the folder of the spec. */
  file: string;
  exists: boolean;
  names: string[];
  /** In the example file or held by the same app of the spec to be like, and neither in the secrets nor in the plain `env` of the app. */
  missing: string[];
}

/** The spec of another environment, whose apps say which variables the ones of this spec need. */
export interface Like {
  spec: Spec;
  baseDir: string;
}

/** The names the secrets file of each app of a spec holds; none for an app without one, or whose file is not there. */
async function heldByApp(like: Like | undefined): Promise<Map<string, string[]>> {
  const held = new Map<string, string[]>();
  for (const app of like ? withSecrets(like.spec) : []) {
    const text = await readSecretsFile(path.resolve(like!.baseDir, app.secrets));
    if (text !== undefined) held.set(app.name, secretNames(text, app.secrets));
  }
  return held;
}

const withSecrets = (spec: Spec) => (spec.apps ?? []).filter((a): a is App & { secrets: string } => !!a.secrets);

/** The names of a .env-style file, without reading or keeping its values. */
const namesOf = (text: string) => [...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1]!);

export async function appSecretsStatus(spec: Spec, baseDir: string, example = ".env.example", like?: Like): Promise<{ apps: AppSecrets[]; without: string[]; example?: string; like?: string }> {
  const exampleText = await readFile(path.resolve(baseDir, example), "utf8").catch(() => undefined);
  const inExample = exampleText === undefined ? [] : namesOf(exampleText);
  const inLike = await heldByApp(like);
  const missingOf = (app: App, names: string[]) =>
    [...new Set([...inExample, ...(inLike.get(app.name) ?? [])])].filter((n) => !names.includes(n) && !(n in (app.env ?? {})));
  const apps: AppSecrets[] = [];
  for (const app of withSecrets(spec)) {
    const text = await readSecretsFile(path.resolve(baseDir, app.secrets));
    const names = text === undefined ? [] : secretNames(text, app.secrets);
    apps.push({ app: app.name, file: app.secrets, exists: text !== undefined, names, missing: missingOf(app, names) });
  }
  for (const app of (spec.apps ?? []).filter((a) => a.infisical)) {
    const { describeSource, infisicalVars } = await import("./infisical.js");
    // Only the names leave this function, never the values.
    const names = Object.keys((await infisicalVars(app.infisical!)).vars).sort();
    apps.push({ app: app.name, file: describeSource(app.infisical!), exists: true, names, missing: missingOf(app, names) });
  }
  const without = (spec.apps ?? []).filter((a) => !a.secrets && !a.infisical).map((a) => a.name);
  return { apps, without, ...(exampleText === undefined ? {} : { example }), ...(like ? { like: like.spec.name } : {}) };
}

export function formatAppSecrets(s: Awaited<ReturnType<typeof appSecretsStatus>>): string {
  const lines = s.apps.map((a) => {
    const held = a.exists ? (a.names.length ? `holds ${a.names.join(", ")}` : "holds no variables") : "does not exist yet";
    const asked = [s.example, s.like ? `'${s.like}'` : undefined].filter(Boolean).join(" and ");
    return `${a.app}: ${a.file} ${held}.${a.missing.length ? ` Missing from ${asked}: ${a.missing.join(", ")}.` : ""}`;
  });
  if (s.without.length) lines.push(`Without secret variables: ${s.without.join(", ")}. To give one some, add secrets: secrets/<app>.env to it in the spec, or infisical: { project, environment } when they are kept in Infisical.`);
  if (!lines.length) lines.push("The spec has no apps.");
  return lines.join("\n");
}

// ---- the page ----------------------------------------------------------------

const MAX_IMPORT = 1024 * 1024;

function appFieldset(a: AppSecrets): string {
  const rows = a.names.map((n) => [
    `<small><code>${esc(n)}</code></small>`,
    `<input name="set:${esc(a.app)}:${esc(n)}" type="password" autocomplete="off" placeholder="leave empty to keep it">`,
    `<label class="inline"><input type="checkbox" name="unset:${esc(a.app)}" value="${esc(n)}"> delete ${esc(n)}</label>`,
  ].join(""));
  // The ones it lacks, each with its field: nobody has to remember or type their names.
  const lacking = a.missing.map((n) => [
    `<small><code>${esc(n)}</code> (missing)</small>`,
    `<input name="set:${esc(a.app)}:${esc(n)}" type="password" autocomplete="off" placeholder="its value in this environment">`,
  ].join(""));
  return [
    `<fieldset><legend>${esc(a.app)} <span class="state">${esc(a.file)}</span></legend>`,
    ...rows,
    ...lacking,
    `<small>New variables, one NAME=value per line:</small>`,
    `<textarea name="add:${esc(a.app)}" rows="4" autocomplete="off" spellcheck="false"></textarea>`,
    `<small>Or import a .env file of this computer, by its full path. It stays where it is, in plain text: delete it once the app works.</small>`,
    `<input name="import:${esc(a.app)}" type="text" autocomplete="off" spellcheck="false" placeholder="C:\\Users\\me\\app\\.env">`,
    "</fieldset>",
  ].join("");
}

async function render(spec: Spec, baseDir: string, env: Env, like: Like | undefined, error?: string): Promise<string> {
  const { apps } = await appSecretsStatus(spec, baseDir, undefined, like);
  const pw = hasPassword(env) ? "" : passwordField(PASSWORD_ENV, "The password of the secrets files of this repository (at least 16 characters). Everyone who deploys these apps needs it. To stop typing it, keep it in Infisical (docs/tokens.md).");
  return page(`Variables of the apps of ${spec.name}`, [
    `<h1>Secret variables of the apps of <code>${esc(spec.name)}</code></h1>`,
    `<p>They are saved encrypted in the repository, in the file each app names. Commit those files; never commit a plain .env.</p>`,
    error ? `<p class="err">${esc(error)}</p>` : "",
    apps.length ? `<form method="post">${apps.map(appFieldset).join("")}${pw}<button type="submit">Save</button></form>` : `<p>No app of the spec has a secrets file. Add <code>secrets: secrets/&lt;app&gt;.env</code> to an app in the spec first.</p>`,
  ].join(""));
}

async function imported(file: string): Promise<Record<string, string>> {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new SpecError(`${file} is not a file of this computer.`);
  if (info.size > MAX_IMPORT) throw new SpecError(`${file} is larger than 1 MB; it does not look like a .env file.`);
  const { parseEnvFile } = await import("./apps.js");
  return parseEnvFile(await readFile(file, "utf8"));
}

/** What the form asks for one app: imported first, then the lines added, then the fields changed. */
async function changeFor(app: string, names: string[], fields: URLSearchParams): Promise<Change> {
  const set: Record<string, string> = {};
  const from = fields.get(`import:${app}`)?.trim();
  if (from) Object.assign(set, await imported(from));
  const added = fields.get(`add:${app}`)?.trim();
  if (added) {
    const { parseEnvFile } = await import("./apps.js");
    Object.assign(set, parseEnvFile(added));
  }
  for (const n of names) {
    const value = fields.get(`set:${app}:${n}`);
    if (value) set[n] = value;
  }
  return { set, unset: fields.getAll(`unset:${app}`).filter((n) => names.includes(n)) };
}

const isEmpty = (c: Change) => !Object.keys(c.set ?? {}).length && !(c.unset ?? []).length;

async function save(spec: Spec, baseDir: string, env: Env, like: Like | undefined, fields: URLSearchParams): Promise<{ names: string[]; html: string }> {
  const { apps } = await appSecretsStatus(spec, baseDir, undefined, like);
  const changes = await Promise.all(apps.map(async (a) => ({ a, change: await changeFor(a.app, [...a.names, ...a.missing], fields) })));
  const todo = changes.filter(({ change }) => !isEmpty(change));
  if (!todo.length) throw new SpecError("Nothing to save: every field was empty.");
  const password = hasPassword(env) ? env[PASSWORD_ENV]! : (fields.get(PASSWORD_ENV) ?? "");
  if (password.length < 16) throw new SpecError(`${PASSWORD_ENV} must be at least 16 characters.`);
  const lines: string[] = [];
  for (const { a, change } of todo) lines.push(await updateSecretsFile(path.resolve(baseDir, a.file), password, change));
  // Kept only in the memory of this process, so apply can open the files.
  if (!hasPassword(env)) env[PASSWORD_ENV] = password;
  const names = todo.flatMap(({ change }) => [...Object.keys(change.set ?? {}), ...(change.unset ?? [])]);
  return { names, html: page("Saved", `<p class="ok">${lines.map(esc).join("<br>")}</p><p>You can close this tab and go back to the agent.</p>`) };
}

export function startAppSecretsPage(spec: Spec, baseDir: string, opts: { env?: Env; timeoutMs?: number; like?: Like } = {}): Promise<LocalPage> {
  const env = opts.env ?? process.env;
  return startLocalPage({ render: (error) => render(spec, baseDir, env, opts.like, error), save: (fields) => save(spec, baseDir, env, opts.like, fields) }, opts);
}
