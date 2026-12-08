import { createSign } from "node:crypto";

/** The parts of the JSON key of a Google Cloud service account that stardust uses. */
export interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** The key, or why it is not one. */
export function parseServiceAccount(text: string): ServiceAccount | string {
  try {
    // SAFETY: checked just below for the fields that are used.
    const key = JSON.parse(text) as ServiceAccount & { type?: string };
    if (key.type !== "service_account" || !key.client_email || !key.private_key) return "It is not the JSON key of a service account.";
    return key;
  } catch {
    return "It is not JSON: paste the whole content of the key file.";
  }
}

/** An access token for the service account (OAuth 2.0 JWT bearer grant). */
export async function googleToken(key: ServiceAccount, request: Fetch): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = key.token_uri ?? "https://oauth2.googleapis.com/token";
  const claims = { iss: key.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: tokenUri, iat: now, exp: now + 600 };
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key);
  const res = await request(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(signature)}` }).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Google does not accept this key (HTTP ${res.status}); it may have been deleted.`);
  // SAFETY: the token endpoint answers a successful grant with an access token.
  return ((await res.json()) as { access_token: string }).access_token;
}
