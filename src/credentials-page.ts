import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { changeCredentials, credentialsFile, savedNames } from "./credentials.js";
import { requirements, type Requirement } from "./requirements.js";
import { PASSWORD_ENV, readSecretsFile } from "./secrets.js";
import type { Spec } from "./spec.js";

/**
 * A page on this machine where the person pastes the tokens of a cluster, so
 * they never pass through the chat (docs/flujo-usuario.md). It listens only on
 * 127.0.0.1, under a path nobody else knows, answers only requests addressed
 * to itself, and closes once the tokens are saved or after `timeoutMs`.
 */

type Env = Record<string, string | undefined>;

export interface CredentialsPage {
  url: string;
  /** Resolves with the names saved, or with none when it expires or is closed. */
  done: Promise<string[]>;
  close: () => void;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STYLE = `body{font-family:system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f}
fieldset{border:1px solid #d2d2d7;border-radius:8px;margin:1rem 0;padding:.75rem 1rem}legend{font-weight:600;font-family:monospace}
input{width:100%;box-sizing:border-box;padding:.5rem;font-family:monospace;margin-top:.4rem}small{color:#6e6e73;display:block;margin:.2rem 0}
.state{font-weight:400;color:#6e6e73}.err{background:#fde8e8;border-radius:8px;padding:.75rem 1rem}.ok{background:#e6f4ea;border-radius:8px;padding:.75rem 1rem}
button{padding:.6rem 1.4rem;font-size:1rem;border-radius:8px;border:0;background:#0071e3;color:#fff;cursor:pointer}`;

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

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

async function form(spec: Spec, env: Env, error?: string): Promise<string> {
  const saved = await savedNames(spec, env);
  const list = requirements(spec).filter((r) => r.name !== PASSWORD_ENV);
  const state = (r: Requirement) => (env[r.name]?.trim() ? "set in the environment" : saved.includes(r.name) ? "saved" : r.optional ? `optional: ${r.optional}` : "missing");
  const exists = (await readSecretsFile(credentialsFile(spec.name, env))) !== undefined;
  const pw = hasPassword(env)
    ? ""
    : `<fieldset><legend>${PASSWORD_ENV}</legend><small>${exists ? "The password the credentials of this cluster were saved with." : "A password of at least 16 characters to encrypt them. Keep it: without it they cannot be read."} It is not saved; stardust keeps it in memory while it runs.</small><input name="${PASSWORD_ENV}" type="password" autocomplete="off"></fieldset>`;
  return page(`Credentials of ${spec.name}`, [
    `<h1>Credentials of <code>${esc(spec.name)}</code></h1>`,
    `<p>They are saved encrypted on this computer, in <code>${esc(credentialsFile(spec.name, env))}</code>. Create each token with only the permissions listed: those kept in the cluster could be read by anyone who takes it.</p>`,
    error ? `<p class="err">${esc(error)}</p>` : "",
    `<form method="post">`,
    ...list.map((r) => field(r, state(r))),
    pw,
    `<button type="submit">Save</button></form>`,
  ].join(""));
}

async function body(req: IncomingMessage): Promise<URLSearchParams> {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 256 * 1024) throw new Error("too large");
  }
  return new URLSearchParams(text);
}

const hasPassword = (env: Env) => (env[PASSWORD_ENV] ?? "").length >= 16;

/** The non-empty fields the spec uses; never the password, which opens the file. */
function pasted(spec: Spec, fields: URLSearchParams): Record<string, string> {
  const set: Record<string, string> = {};
  for (const { name } of requirements(spec)) {
    const value = fields.get(name)?.trim();
    if (value && name !== PASSWORD_ENV) set[name] = value;
  }
  return set;
}

export async function startCredentialsPage(spec: Spec, opts: { env?: Env; timeoutMs?: number } = {}): Promise<CredentialsPage> {
  const env = opts.env ?? process.env;
  const secretPath = `/${randomBytes(24).toString("hex")}`;
  let finish: (names: string[]) => void = () => {};
  const done = new Promise<string[]>((resolve) => (finish = resolve));
  let host = "";

  const send = (res: ServerResponse, status: number, html: string) => {
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    });
    res.end(html);
  };

  /**
   * Only requests for this exact address: a page elsewhere, or a name that
   * resolves to 127.0.0.1 (DNS rebinding), cannot reach the form.
   */
  const addressedHere = (req: IncomingMessage) => {
    const origin = req.headers.origin;
    if (req.headers.host !== host || (origin && origin !== `http://${host}`)) return false;
    return new URL(req.url ?? "/", `http://${host}`).pathname === secretPath;
  };

  const save = async (req: IncomingMessage, res: ServerResponse) => {
    const fields = await body(req);
    const set = pasted(spec, fields);
    if (!Object.keys(set).length) return send(res, 400, await form(spec, env, "Nothing to save: every field was empty."));
    const password = hasPassword(env) ? env[PASSWORD_ENV]! : (fields.get(PASSWORD_ENV) ?? "");
    try {
      await changeCredentials(spec, { set }, { ...env, [PASSWORD_ENV]: password });
    } catch (err) {
      return send(res, 400, await form(spec, env, (err as Error).message));
    }
    // Kept only in the memory of this process, so plan and apply can open the file.
    if (!hasPassword(env)) env[PASSWORD_ENV] = password;
    const names = Object.keys(set);
    res.on("finish", () => {
      close();
      finish(names);
    });
    send(res, 200, page("Saved", `<p class="ok">Saved: <code>${esc(names.join(", "))}</code>. You can close this tab and go back to the agent.</p>`));
  };

  const server = createServer(async (req, res) => {
    try {
      if (!addressedHere(req)) return void res.writeHead(404).end();
      if (req.method === "GET") return send(res, 200, await form(spec, env));
      if (req.method === "POST") return await save(req, res);
      res.writeHead(405).end();
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not open the credentials page.");
  host = `127.0.0.1:${address.port}`;
  const timer = setTimeout(() => {
    close();
    finish([]);
  }, opts.timeoutMs ?? 10 * 60_000);
  timer.unref?.();

  function close() {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
  }

  return { url: `http://${host}${secretPath}`, done, close: () => { close(); finish([]); } };
}
