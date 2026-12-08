import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SpecError } from "./spec.js";

/**
 * Calls to Google Cloud with the user's own gcloud session, for gcp-setup.ts: the person who owns the
 * project, not a service account (there is none yet). The token is asked of gcloud and never kept.
 */

type Env = Record<string, string | undefined>;
export type Request = typeof fetch;

/** Where the gcloud installer puts it when it is not in PATH (Windows, then macOS and Linux). */
function gcloudCandidates(env: Env): string[] {
  const win = process.platform === "win32";
  const name = win ? "gcloud.cmd" : "gcloud";
  const dirs = win
    ? [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Google", "Cloud SDK", "google-cloud-sdk", "bin"), env["ProgramFiles(x86)"] && path.join(env["ProgramFiles(x86)"], "Google", "Cloud SDK", "google-cloud-sdk", "bin")]
    : [path.join(os.homedir(), "google-cloud-sdk", "bin"), "/usr/lib/google-cloud-sdk/bin", "/opt/homebrew/bin", "/usr/local/bin"];
  return [env.STARDUST_GCLOUD ?? "", name, ...dirs.filter((d): d is string => !!d).map((d) => path.join(d, name))].filter(Boolean);
}

const NO_GCLOUD = "gcp_setup uses your gcloud session, and gcloud was not found. Install the Google Cloud CLI (https://cloud.google.com/sdk/docs/install), run `gcloud auth login`, or set STARDUST_GCLOUD to its path.";

/** An access token of the account gcloud is logged in with. */
export function gcloudToken(env: Env = process.env): string {
  for (const cmd of gcloudCandidates(env)) {
    if (path.isAbsolute(cmd) && !existsSync(cmd)) continue;
    let out: { exitCode: number | null; stdout: Buffer; stderr: Buffer };
    try {
      out = Bun.spawnSync([cmd, "auth", "print-access-token"], { stdout: "pipe", stderr: "pipe" });
    } catch {
      continue;
    }
    const token = out.stdout.toString().trim();
    if (out.exitCode === 0 && token) return token;
    throw new SpecError(`gcloud has no session to use: ${out.stderr.toString().trim().split("\n").pop() ?? ""}. Run \`gcloud auth login\` with the account that owns (or may create) the project, then try again.`);
  }
  throw new SpecError(NO_GCLOUD);
}

export type Call = <T>(method: string, url: string, body?: unknown) => Promise<T>;

/** Google's answer to a call that failed, with what usually fixes it. */
export class GoogleError extends SpecError {
  constructor(readonly status: number, readonly text: string, what: string) {
    super(`Google answered HTTP ${status} to ${what}: ${(/"message":\s*"([^"]*)"/.exec(text)?.[1] ?? text).slice(0, 300)}`);
  }
}

/** A caller of Google's REST APIs with the token; a missing resource answers undefined when `soft` is asked. */
export function googleApi(token: string, request: Request = fetch, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Call & { soft: <T>(url: string) => Promise<T | undefined> } {
  const send = (method: string, url: string, body?: unknown) =>
    request(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
  // A connection Google closed is tried again when only reading (an ECONNRESET seen on 2026-12-08).
  const sent = async (method: string, url: string, body?: unknown): Promise<Response> => {
    for (let i = 0; ; i++) {
      try {
        return await send(method, url, body);
      } catch (err) {
        if (method !== "GET" || i >= 2) throw err;
        await sleep(2_000);
      }
    }
  };
  const call = async <T>(method: string, url: string, body?: unknown): Promise<T> => {
    let res = await sent(method, url, body);
    // gcloud's session counts against a quota shared by every gcloud user: a 429 passes in a minute (seen on 2026-12-08).
    for (let i = 0; res.status === 429 && i < 6; i++) {
      await sleep(15_000);
      res = await sent(method, url, body);
    }
    const text = await res.text();
    if (!res.ok) throw new GoogleError(res.status, text, `${method} ${url.replace(/\?.*$/, "")}`);
    // SAFETY: Google's REST APIs answer JSON; each caller names the fields it reads.
    return (text ? JSON.parse(text) : {}) as T;
  };
  const soft = async <T>(url: string): Promise<T | undefined> => {
    try {
      return await call<T>("GET", url);
    } catch (err) {
      // A project, or an API not enabled yet, answers 403 for what it does not have.
      if (err instanceof GoogleError && (err.status === 404 || err.status === 403)) return undefined;
      throw err;
    }
  };
  return Object.assign(call, { soft });
}

interface Operation { name?: string; done?: boolean; status?: string; selfLink?: string; error?: unknown }

/**
 * Waits for a long-running operation: Resource Manager and Service Usage answer `done`, Compute Engine
 * `status: DONE`. `base` is where its name is asked again; Compute answers a selfLink instead.
 */
export async function waitFor(call: Call, op: Operation, base: string, sleep: (ms: number) => Promise<void>, what: string, tries = 120): Promise<void> {
  let current = op;
  for (let i = 0; i < tries; i++) {
    if (current.done || current.status === "DONE") {
      if (current.error) throw new SpecError(`Google could not ${what}: ${JSON.stringify(current.error).slice(0, 300)}`);
      return;
    }
    await sleep(5_000);
    current = await call<Operation>("GET", current.selfLink ?? `${base}/${current.name}`);
  }
  throw new SpecError(`Google did not finish to ${what} in ${Math.round((tries * 5) / 60)} minutes; run gcp_setup again later: it goes on from where it is.`);
}
