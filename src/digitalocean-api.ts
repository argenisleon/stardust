import { SpecError } from "./spec.js";

/**
 * DigitalOcean's API, for what runs on the user's computer: one way to send a request with a token.
 * Paths start after /v2. The calls made from inside the cluster (firewalls.ts, storage.ts) keep their
 * own, since changing them takes a new agent image.
 */

type Request = (url: string, init?: RequestInit) => Promise<Response>;

/** Sends a request and gives the answer as it came: what a status means is the caller's. */
export function digitalOcean(token: string, request: Request = fetch, timeoutMs = 30_000) {
  return (method: string, route: string, body?: unknown): Promise<Response> =>
    request(`https://api.digitalocean.com/v2${route}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
}

/** For the calls that only go on with an answer: its body, or an error with what DigitalOcean said. */
export function digitalOceanJson(token: string, request: Request = fetch, hint: (status: number) => string = () => "") {
  const send = digitalOcean(token, request);
  return async <T>(method: string, route: string, body?: unknown): Promise<T> => {
    const res = await send(method, route, body);
    const text = await res.text();
    if (!res.ok) throw new SpecError(`DigitalOcean answered HTTP ${res.status} to ${method} ${route}: ${text.slice(0, 200)}${hint(res.status)}`);
    // SAFETY: the documented body of that route of DigitalOcean's API; empty for a DELETE.
    return (text ? JSON.parse(text) : null) as T;
  };
}
