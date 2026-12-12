/**
 * Turns on the machines of a cluster that are off (powered off in the panel, or stopped by the provider), in
 * two steps like destroy: power_on_plan says which are off and saves an id; power_on turns on only those, with
 * that id. Machines are found by the cluster's tag or label, so the ones the autoscaler made count too.
 */
import { clusterInstances, deployKey, startInstances } from "./aws.js";
import { digitalOcean } from "./digitalocean-api.js";
import { googleToken, parseServiceAccount } from "./google.js";
import { saveReview, takeReview } from "./reviewed.js";
import { SpecError, type Spec } from "./spec.js";

type Fetch = typeof fetch;
type Env = Record<string, string | undefined>;

interface Machine { id: string; name: string; off: boolean; zone?: string }

interface Cloud {
  list: (spec: Spec) => Promise<Machine[]>;
  start: (m: Machine) => Promise<void>;
}

async function json<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) throw new SpecError(`${what}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  // SAFETY: T is the shape of the provider's documented answer for that call; 204 has no body.
  return res.status === 204 ? ({} as T) : ((await res.json()) as T);
}

function need(env: Env, name: string): string {
  const v = env[name];
  if (!v) throw new SpecError(`${name} is not set: save it with credentials (it is the token that deploys this cluster).`);
  return v;
}

function digitalocean(env: Env, request: Fetch): Cloud {
  const token = need(env, "DIGITALOCEAN_TOKEN");
  const call = digitalOcean(token, request);
  return {
    list: async (spec) => {
      const { droplets } = await json<{ droplets: { id: number; name: string; status: string }[] }>(await call("GET", `/droplets?tag_name=stardust-${spec.name}&per_page=200`), "DigitalOcean did not list the machines");
      return droplets.map((d) => ({ id: String(d.id), name: d.name, off: d.status === "off" }));
    },
    start: async (m) => void (await json(await call("POST", `/droplets/${m.id}/actions`, { type: "power_on" }), `DigitalOcean did not turn on ${m.name}`)),
  };
}

function vultr(env: Env, request: Fetch): Cloud {
  const key = need(env, "VULTR_API_KEY");
  const call = (method: string, p: string) => request(`https://api.vultr.com/v2${p}`, { method, headers: { Authorization: `Bearer ${key}` } });
  return {
    list: async (spec) => {
      const { instances } = await json<{ instances: { id: string; label: string; power_status: string }[] }>(await call("GET", `/instances?tag=stardust-${spec.name}&per_page=500`), "Vultr did not list the machines");
      return instances.map((i) => ({ id: i.id, name: i.label, off: i.power_status === "stopped" }));
    },
    start: async (m) => void (await json(await call("POST", `/instances/${m.id}/start`), `Vultr did not turn on ${m.name}`)),
  };
}

function hetzner(env: Env, request: Fetch): Cloud {
  const token = need(env, "HCLOUD_TOKEN");
  const call = (method: string, p: string) => request(`https://api.hetzner.cloud/v1${p}`, { method, headers: { Authorization: `Bearer ${token}` } });
  return {
    list: async (spec) => {
      const { servers } = await json<{ servers: { id: number; name: string; status: string }[] }>(await call("GET", `/servers?label_selector=${encodeURIComponent(`stardust-cluster=${spec.name}`)}&per_page=50`), "Hetzner did not list the machines");
      return servers.map((s) => ({ id: String(s.id), name: s.name, off: s.status === "off" }));
    },
    start: async (m) => void (await json(await call("POST", `/servers/${m.id}/actions/poweron`), `Hetzner did not turn on ${m.name}`)),
  };
}

function gcp(env: Env, request: Fetch): Cloud {
  const key = parseServiceAccount(need(env, "GOOGLE_CREDENTIALS"));
  if (typeof key === "string") throw new SpecError(`GOOGLE_CREDENTIALS: ${key}`);
  const project = env.GOOGLE_PROJECT ?? key.project_id;
  if (!project) throw new SpecError("GOOGLE_PROJECT is not set, and the key names no project.");
  const base = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(project)}`;
  let token: string | undefined;
  const call = async (method: string, url: string) => {
    token ??= await googleToken(key, request);
    return request(url, { method, headers: { Authorization: `Bearer ${token}` } });
  };
  return {
    list: async (spec) => {
      const filter = encodeURIComponent(`labels.stardust-cluster=${spec.name}`);
      const { items } = await json<{ items?: Record<string, { instances?: { id: string; name: string; status: string }[] }> }>(await call("GET", `${base}/aggregated/instances?filter=${filter}`), "Google Cloud did not list the machines");
      return Object.entries(items ?? {}).flatMap(([scope, s]) => (s.instances ?? []).map((i) => ({
        id: i.id, name: i.name, zone: scope.replace(/^zones\//, ""), off: i.status === "TERMINATED" || i.status === "STOPPED" || i.status === "SUSPENDED",
      })));
    },
    start: async (m) => void (await json(await call("POST", `${base}/zones/${m.zone}/instances/${m.name}/start`), `Google Cloud did not turn on ${m.name}`)),
  };
}

function aws(env: Env, request: Fetch): Cloud {
  const key = deployKey(env);
  if (!key) throw new SpecError("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not set: save them with credentials (they are the key that deploys this cluster).");
  let region = "";
  return {
    list: async (spec) => {
      region = spec.region;
      return (await clusterInstances(key, spec.region, spec.name, request)).map((i) => ({ id: i.id, name: i.name || i.id, off: i.state === "stopped" }));
    },
    start: (m) => startInstances(key, region, [m.id], request),
  };
}

const CLOUDS: Record<Spec["provider"], (env: Env, request: Fetch) => Cloud> = { digitalocean, vultr, hetzner, gcp, aws };

export interface PowerDeps { env?: Env; request?: Fetch }

const offOf = (machines: Machine[]) => machines.filter((m) => m.off).sort((a, b) => a.name.localeCompare(b.name));

/** Which machines of the cluster are off, and an id to turn them on. */
export async function previewPowerOn(spec: Spec, dir: string, deps: PowerDeps = {}): Promise<string> {
  const cloud = CLOUDS[spec.provider](deps.env ?? process.env, deps.request ?? fetch);
  const machines = await cloud.list(spec);
  if (machines.length === 0) return `No machine of '${spec.name}' was found in ${spec.provider}: the cluster is not deployed, or was deployed with another account.`;
  const off = offOf(machines);
  if (off.length === 0) return `Every machine of '${spec.name}' is on (${machines.length}). If something is down, look at status: the cause is not a machine that is off.`;
  const id = await saveReview(dir, "power_on", off.map((m) => m.id));
  return [
    `Off in ${spec.provider}: ${off.map((m) => m.name).join(", ")} (of ${machines.length} machine(s) of '${spec.name}').`,
    "Turning them on boots them from their disk as they were: each node rejoins the cluster in a minute or two, the node guard takes its mark off, and what was waiting for it starts again. Nothing is created or deleted; a machine that is off is still billed by most providers.",
    `Power-on id: ${id}`,
  ].join("\n");
}

/** Turns on the machines power_on_plan found off, if they still are the ones off. */
export async function powerOn(spec: Spec, dir: string, id: string, deps: PowerDeps = {}): Promise<string> {
  const cloud = CLOUDS[spec.provider](deps.env ?? process.env, deps.request ?? fetch);
  const off = offOf(await cloud.list(spec));
  await takeReview(dir, "power_on", id, off.map((m) => m.id));
  for (const m of off) await cloud.start(m);
  return `Asked ${spec.provider} to turn on ${off.map((m) => m.name).join(", ")}. Call status in two minutes to see the nodes Ready again.`;
}
