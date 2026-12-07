#!/usr/bin/env bun
import { kubernetesApi } from "./in-cluster.js";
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

/** Whether the machine of a node is on, off or gone. Any doubt is "unknown", which never marks. */
async function machine(name: string): Promise<Machine> {
  try {
    const res = await fetch(provider.url(name), {
      headers: { authorization: `Bearer ${process.env[provider.tokenVar] ?? ""}` },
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

const state = { stopping: false, wake: undefined as (() => void) | undefined, last: undefined as string | undefined };
process.on("SIGTERM", () => {
  state.stopping = true;
  state.wake?.();
});

log("stardust node guard watching for nodes whose machine is powered off");
while (!state.stopping) {
  try {
    await round();
    state.last = undefined;
  } catch (err) {
    const message = (err as Error).message.split("\n")[0];
    if (message !== state.last) log(`could not check the nodes: ${message}`);
    state.last = message;
  }
  await new Promise<void>((resolve) => {
    state.wake = resolve;
    setTimeout(resolve, GUARD.intervalMs);
  });
}
log("stopped");
process.exit(0);
