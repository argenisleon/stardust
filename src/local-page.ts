import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/**
 * A form on this machine where the person types what must never pass through
 * the chat: the tokens of a cluster (credentials-page.ts) and the variables of
 * the apps (app-secrets-page.ts). It listens only on 127.0.0.1, under a path
 * nobody else knows, answers only requests addressed to itself, and closes once
 * the form is saved or after `timeoutMs`.
 */

export interface LocalPage {
  url: string;
  /** Resolves with the names saved, or with none when it expires or is closed. */
  done: Promise<string[]>;
  close: () => void;
}

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STYLE = `body{font-family:system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f}
fieldset{border:1px solid #d2d2d7;border-radius:8px;margin:1rem 0;padding:.75rem 1rem}legend{font-weight:600;font-family:monospace}
input,textarea{width:100%;box-sizing:border-box;padding:.5rem;font-family:monospace;margin-top:.4rem}small{color:#6e6e73;display:block;margin:.2rem 0}
label.inline{display:flex;gap:.5rem;align-items:center;margin-top:.3rem}label.inline input{width:auto;margin:0}
.state{font-weight:400;color:#6e6e73}.err{background:#fde8e8;border-radius:8px;padding:.75rem 1rem}.ok{background:#e6f4ea;border-radius:8px;padding:.75rem 1rem}
button{padding:.6rem 1.4rem;font-size:1rem;border-radius:8px;border:0;background:#0071e3;color:#fff;cursor:pointer}`;

/**
 * The referrer holds the secret path, so it is sent to this page only. Not "no-referrer": with it a browser
 * sends "Origin: null" with the form, which addressedHere refuses, and nothing is saved.
 */
export function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="same-origin"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

/** The field of the password that opens the encrypted files, when the process does not have it yet. */
export function passwordField(name: string, help: string): string {
  return `<fieldset><legend>${esc(name)}</legend><small>${esc(help)} It is not saved; stardust keeps it in memory while it runs.</small><input name="${esc(name)}" type="password" autocomplete="off"></fieldset>`;
}

async function body(req: IncomingMessage): Promise<URLSearchParams> {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 1024 * 1024) throw new Error("too large");
  }
  return new URLSearchParams(text);
}

export interface LocalForm {
  /** The form, with an error from the last attempt if any. */
  render: (error?: string) => Promise<string>;
  /** Saves what was typed and returns what to tell the person and the agent; throws to show the form again with the error. */
  save: (fields: URLSearchParams) => Promise<{ names: string[]; html: string }>;
}

export async function startLocalPage(form: LocalForm, opts: { timeoutMs?: number } = {}): Promise<LocalPage> {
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
    let saved: { names: string[]; html: string };
    try {
      saved = await form.save(await body(req));
    } catch (err) {
      return send(res, 400, await form.render((err as Error).message));
    }
    res.on("finish", () => {
      close();
      finish(saved.names);
    });
    send(res, 200, saved.html);
  };

  const server = createServer(async (req, res) => {
    try {
      if (!addressedHere(req)) return void res.writeHead(404).end();
      if (req.method === "GET") return send(res, 200, await form.render());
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
  if (!address || typeof address === "string") throw new Error("Could not open the page.");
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
