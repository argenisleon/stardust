import { SpecError } from "./spec.js";

/** Cloudflare's API, failing with its own message. Paths start after /client/v4. */

export type Request = typeof fetch;
export type Call = <T>(method: string, path: string, body?: unknown, raw?: BodyInit) => Promise<T>;

export const CLOUDFLARE = {
  tokenEnv: "STARDUST_CLOUDFLARE_TOKEN",
  accountEnv: "STARDUST_CLOUDFLARE_ACCOUNT",
  /** The token that creates the others (cloudflare-setup.ts), and what it must be allowed in the dashboard's words. */
  setupTokenEnv: "STARDUST_CLOUDFLARE_SETUP_TOKEN",
  setupPermissions: ["Account: Account API Tokens: Edit", "Account: Workers R2 Storage: Edit"],
};

export interface CloudflareAccount {
  token: string;
  account: string;
}

export function cloudflareAccount(env: Record<string, string | undefined> = process.env): CloudflareAccount {
  const token = env[CLOUDFLARE.tokenEnv]?.trim() ?? "";
  const account = env[CLOUDFLARE.accountEnv]?.trim() ?? "";
  const missing = [...(token ? [] : [CLOUDFLARE.tokenEnv]), ...(account ? [] : [CLOUDFLARE.accountEnv])];
  if (missing.length) throw new SpecError(`Cloudflare needs ${missing.join(" and ")}; see docs/monitor.md.`);
  if (!/^[0-9a-f]{32}$/.test(account)) throw new SpecError(`${CLOUDFLARE.accountEnv} is the 32-character id of the Cloudflare account.`);
  return { token, account };
}

export function cloudflare(token: string, request: Request = fetch): Call {
  return async <T>(method: string, path: string, body?: unknown, raw?: BodyInit): Promise<T> => {
    const res = await request(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(raw ? {} : { "content-type": "application/json" }) },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      signal: AbortSignal.timeout(60_000),
    });
    const json = (await res.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: { message?: string }[] };
    if (!res.ok || json.success === false) {
      const why = (json.errors ?? []).map((e) => e.message).join("; ");
      const hint = res.status === 403 || /authentication/i.test(why) ? " (does the token have the permission for this?)" : "";
      throw new SpecError(`Cloudflare answered ${method} ${path.split("?")[0]}: HTTP ${res.status} ${why}${hint}`.trim());
    }
    return json.result as T;
  };
}
