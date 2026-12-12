#!/usr/bin/env bun
import { awsQuery, parseAwsKey } from "./aws.js";
import { googleToken, parseServiceAccount, type ServiceAccount } from "./google.js";
import { kubernetesApi, runRounds } from "./in-cluster.js";
import { decide, GUARD, GUARD_PROVIDERS, guardPatch, parseNodes, suspects, type GuardAction, type GuardProvider, type Machine, type NodeView } from "./node-guard.js";

/** Entry point of the node guard, which runs from the agent image next to the disk driver. */

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

// A guard installed before it knew other providers has no variable: it was DigitalOcean's.
const named = process.env.STARDUST_GUARD_PROVIDER ?? "digitalocean";
if (!(named in GUARD_PROVIDERS)) {
  log(`the guard does not know the provider '${named}'`);
  process.exit(1);
}
// SAFETY: checked just above to be one of the keys.
const provider = GUARD_PROVIDERS[named as GuardProvider];

const secret = process.env[provider.tokenVar] ?? "";
// Google: the variable holds the key of a service account, traded for an access token that lasts 10 minutes.
const key: ServiceAccount | string | undefined = provider.serviceAccount ? parseServiceAccount(secret) : undefined;
let google: { token: string; until: number } | undefined;

async function bearer(): Promise<string> {
  if (key === undefined) return secret;
  if (typeof key === "string") throw new Error(key);
  if (!google || Date.now() > google.until) google = { token: await googleToken(key, fetch), until: Date.now() + 8 * 60_000 };
  return google.token;
}

/** AWS: DescribeInstances by the node's Name tag, signed with the key of the disk driver. */
async function awsAnswer(name: string): Promise<string> {
  const aws = parseAwsKey(secret);
  if (typeof aws === "string") throw new Error(aws);
  const region = process.env.AWS_REGION ?? "";
  const { status, xml } = await awsQuery(aws, { service: "ec2", region, params: { Action: "DescribeInstances", "Filter.1.Name": "tag:Name", "Filter.1.Value.1": name } });
  if (status !== 200) throw new Error(`HTTP ${status}`);
  return xml;
}

/** Whether the machine of a node is on, off or gone. Any doubt is "unknown", which never marks. */
async function machine(name: string): Promise<Machine> {
  try {
    if (named === "aws") return provider.read(await awsAnswer(name));
    const project = typeof key === "object" ? (process.env.GOOGLE_PROJECT || key.project_id) : undefined;
    const res = await fetch(provider.url(name, project), {
      headers: { authorization: `Bearer ${await bearer()}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return provider.read(await res.text());
  } catch (err) {
    log(`could not ask ${provider.label} about ${name}: ${(err as Error).message}`);
    return "unknown";
  }
}

/** Nodes already reported as not answering with their machine on, so it is said once. */
const reported = new Set<string>();

function reportOn(name: string): void {
  if (reported.has(name)) return;
  reported.add(name);
  log(`${name} does not answer but its machine is on: its disks stay until Kubernetes lets them go`);
}

async function machinesOf(nodes: NodeView[], now: number): Promise<Record<string, Machine>> {
  const machines: Record<string, Machine> = {};
  for (const name of suspects(nodes, now)) {
    machines[name] = await machine(name);
    if (machines[name] === "on") reportOn(name);
  }
  const down = new Set(nodes.filter((n) => !n.ready).map((n) => n.name));
  for (const name of reported) if (!down.has(name)) reported.delete(name);
  return machines;
}

async function act({ node, action }: GuardAction, machines: Record<string, Machine>): Promise<void> {
  const url = `/api/v1/nodes/${encodeURIComponent(node)}`;
  const current = await (await kubernetesApi("GET", url)).json();
  // SAFETY: the body of GET /api/v1/nodes/<name> is a Node.
  await kubernetesApi("PATCH", url, { contentType: "application/merge-patch+json", body: guardPatch(current as Parameters<typeof guardPatch>[0], action) });
  log(action === "mark"
    ? `${node}: its machine is ${machines[node]}; marked out of service, so its pods and disks move now`
    : `${node} answers again; no longer out of service`);
}

async function round(): Promise<void> {
  const nodes = parseNodes(await (await kubernetesApi("GET", "/api/v1/nodes")).text());
  const now = Date.now();
  const machines = await machinesOf(nodes, now);
  for (const action of decide(nodes, machines, now)) await act(action, machines);
}

log("stardust node guard watching for nodes whose machine is powered off");
await runRounds(round, GUARD.intervalMs, log, "check the nodes");
