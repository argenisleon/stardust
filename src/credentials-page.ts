import { changeCredentials, credentialsFile, keyOf, requirementsOf, savedNames, type Holder } from "./credentials.js";
import { esc, page, passwordField, startLocalPage, type LocalPage } from "./local-page.js";
import type { Requirement } from "./requirements.js";
import { PASSWORD_ENV, readSecretsFile } from "./secrets.js";

/**
 * The page where the person pastes the tokens of a cluster, so they never pass
 * through the chat (docs/flujo-usuario.md). How it listens: local-page.ts.
 */

type Env = Record<string, string | undefined>;

export type CredentialsPage = LocalPage;

function field(r: Requirement, state: string): string {
  const parts = [
    `<fieldset><legend>${esc(r.name)} <span class="state">${esc(state)}${r.kept === "cluster" ? " · kept in the cluster" : ""}</span></legend>`,
    `<small>${esc(r.purpose)}</small>`,
    r.permissions.length ? `<small>Allow only: ${esc(r.permissions.join("; "))}</small>` : "",
    r.create ? `<small>Create it at: <a href="${esc(r.create)}" target="_blank" rel="noopener noreferrer">${esc(r.create)}</a></small>` : "",
    r.note ? `<small>${esc(r.note)}</small>` : "",
    `<input name="${esc(r.name)}" type="${r.secret ? "password" : "text"}" autocomplete="off" spellcheck="false" placeholder="${state === "saved" || state.startsWith("set") ? "leave empty to keep it" : ""}">`,
    "</fieldset>",
  ];
  return parts.join("");
}

async function form(spec: Holder, env: Env, error?: string): Promise<string> {
  const saved = await savedNames(spec, env);
  const list = requirementsOf(spec).filter((r) => r.name !== PASSWORD_ENV);
  const state = (r: Requirement) => (env[r.name]?.trim() ? "set in the environment" : saved.includes(r.name) ? "saved" : r.optional ? `optional: ${r.optional}` : "missing");
  const exists = (await readSecretsFile(credentialsFile(keyOf(spec), env))) !== undefined;
  const pw = hasPassword(env) ? "" : passwordField(PASSWORD_ENV, exists ? "The password the credentials of this cluster were saved with." : "A password of at least 16 characters to encrypt them. Keep it: without it they cannot be read. To stop typing it, keep it in Infisical (docs/tokens.md).");
  return page(`Credentials of ${spec.name}`, [
    `<h1>Credentials of <code>${esc(spec.name)}</code></h1>`,
    `<p>They are saved encrypted on this computer, in <code>${esc(credentialsFile(keyOf(spec), env))}</code>. Create each token with only the permissions listed: those kept in the cluster could be read by anyone who takes it.</p>`,
    error ? `<p class="err">${esc(error)}</p>` : "",
    `<form method="post">`,
    ...list.map((r) => field(r, state(r))),
    pw,
    `<button type="submit">Save</button></form>`,
  ].join(""));
}

export const hasPassword = (env: Env) => (env[PASSWORD_ENV] ?? "").length >= 16;

/** The non-empty fields the spec uses; never the password, which opens the file. */
function pasted(spec: Holder, fields: URLSearchParams): Record<string, string> {
  const set: Record<string, string> = {};
  for (const { name } of requirementsOf(spec)) {
    const value = fields.get(name)?.trim();
    if (value && name !== PASSWORD_ENV) set[name] = value;
  }
  return set;
}

export async function startCredentialsPage(spec: Holder, opts: { env?: Env; timeoutMs?: number } = {}): Promise<CredentialsPage> {
  const env = opts.env ?? process.env;
  return startLocalPage({
    render: (error) => form(spec, env, error),
    save: async (fields) => {
      const set = pasted(spec, fields);
      if (!Object.keys(set).length) throw new Error("Nothing to save: every field was empty.");
      const password = hasPassword(env) ? env[PASSWORD_ENV]! : (fields.get(PASSWORD_ENV) ?? "");
      await changeCredentials(spec, { set }, { ...env, [PASSWORD_ENV]: password });
      // Kept only in the memory of this process, so plan and apply can open the file.
      if (!hasPassword(env)) env[PASSWORD_ENV] = password;
      const names = Object.keys(set);
      return { names, html: page("Saved", `<p class="ok">Saved: <code>${esc(names.join(", "))}</code>. You can close this tab and go back to the agent.</p>`) };
    },
  }, opts);
}
