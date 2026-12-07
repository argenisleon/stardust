import { SpecError, type Spec } from "./spec.js";

/**
 * A firewall of a run of a workflow: lets the runner's address reach the APIs of the cluster
 * (Kubernetes 6443, Talos 50000) while it plans or applies, and nothing else. It is not one of the
 * firewalls of the spec, so OpenTofu never sees it; DigitalOcean adds up the rules of every firewall
 * of a machine. Deleted at the end of the run, and any left by a run that was cut short with it.
 */

type Fetch = typeof fetch;
const API = "https://api.digitalocean.com/v2";

const doorPrefix = (cluster: string): string => `${cluster}-ci-`;

function requireDigitalOcean(spec: Spec, env: Record<string, string | undefined>): string {
  if (spec.provider !== "digitalocean") throw new SpecError(`Deploying from a workflow opens the cluster's firewall to the runner, which stardust only does on DigitalOcean so far; '${spec.name}' is on ${spec.provider}.`);
  const token = env.DIGITALOCEAN_TOKEN?.trim();
  if (!token) throw new SpecError("DIGITALOCEAN_TOKEN is not set.");
  return token;
}

async function call(request: Fetch, token: string, method: string, url: string, body?: unknown): Promise<Response> {
  const res = await request(`${API}${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok && res.status !== 404) throw new SpecError(`DigitalOcean answered HTTP ${res.status} to ${method} ${url}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

/** The firewall that lets this address reach the cluster's APIs. */
export function doorFirewall(spec: Spec, ip: string, run: string): Record<string, unknown> {
  const sources = { addresses: [ip.includes(":") ? `${ip}/128` : `${ip}/32`] };
  return {
    name: `${doorPrefix(spec.name)}${run}`.slice(0, 255),
    tags: [`stardust-${spec.name}`],
    inbound_rules: ["6443", "50000"].map((ports) => ({ protocol: "tcp", ports, sources })),
    outbound_rules: [],
  };
}

export async function openDoor(spec: Spec, ip: string, run: string, env: Record<string, string | undefined> = process.env, request: Fetch = fetch): Promise<string> {
  if (!/^[0-9a-f.:]+$/i.test(ip)) throw new SpecError(`'${ip}' is not an IP address.`);
  const token = requireDigitalOcean(spec, env);
  await call(request, token, "POST", "/firewalls", doorFirewall(spec, ip, run));
  return `Opened the APIs of cluster '${spec.name}' to ${ip} for this run.`;
}

export async function closeDoors(spec: Spec, env: Record<string, string | undefined> = process.env, request: Fetch = fetch): Promise<string> {
  const token = requireDigitalOcean(spec, env);
  // SAFETY: the body of GET /v2/firewalls.
  const { firewalls } = (await (await call(request, token, "GET", "/firewalls?per_page=200")).json()) as { firewalls: { id: string; name: string }[] };
  const doors = firewalls.filter((f) => f.name.startsWith(doorPrefix(spec.name)));
  for (const f of doors) await call(request, token, "DELETE", `/firewalls/${f.id}`);
  return `Closed ${doors.length} opening(s) of cluster '${spec.name}' to runners.`;
}
