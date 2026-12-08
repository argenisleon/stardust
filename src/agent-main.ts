#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { Autoscaler, createServer, listen } from "./agent.js";
import * as engine from "./engine.js";
import { applyGuarded } from "./rollout.js";
import { parseSpec } from "./spec.js";
import { attachedTo } from "./storage.js";
import type { NodeState } from "./vultr-iso.js";

/** Entry point of the agent container that runs next to Cluster Autoscaler. */

const specFile = process.env.STARDUST_SPEC ?? "/etc/stardust/spec.yaml";
const dir = process.env.STARDUST_WORKDIR ?? "/work";
const address = process.env.STARDUST_LISTEN ?? "127.0.0.1:8086";
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

/** Asks the Kubernetes API with the pod's own credentials. */
async function kubernetes(method: string, url: string): Promise<Response> {
  const token = await readFile("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8");
  const host = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
  return fetch(`${host}${url}`, { method, headers: { authorization: `Bearer ${token.trim()}` }, signal: AbortSignal.timeout(30_000) });
}

/** Deletes the Node object of a machine that no longer exists. */
async function forgetNode(name: string): Promise<void> {
  const res = await kubernetes("DELETE", `/api/v1/nodes/${encodeURIComponent(name)}`);
  if (!res.ok && res.status !== 404) throw new Error(`deleting node ${name}: HTTP ${res.status}`);
}

async function attachedVolumes(names: string[]): Promise<string[]> {
  const res = await kubernetes("GET", "/apis/storage.k8s.io/v1/volumeattachments");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return attachedTo(await res.text(), names);
}

/** The nodes that are Ready, from the API. */
async function nodesNow(): Promise<NodeState> {
  const res = await kubernetes("GET", "/api/v1/nodes");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { nodeState } = await import("./vultr-iso.js");
  return nodeState(await res.text());
}

let detaching = false;
/** Detaches the Talos ISO of the new Vultr nodes once they join, up to 15 minutes; one run at a time. */
async function detachOnceJoined(cluster: string, key: string): Promise<void> {
  if (detaching) return;
  detaching = true;
  try {
    const { detachWhenJoined } = await import("./vultr-iso.js");
    const { detached, left, stuck } = await detachWhenJoined(cluster, key, nodesNow, { tries: 90, ms: 10_000 });
    if (detached.length) log(`detached the Talos ISO from ${detached.join(", ")}`);
    if (stuck) log(`${stuck} did not come back after its Talos ISO was detached`);
    if (left.length) log(`the Talos ISO stays on ${left.join(", ")}: not Ready after 15 minutes`);
  } catch (err) {
    log(`could not detach the Talos ISO: ${(err as Error).message}`);
  } finally {
    detaching = false;
  }
}

const agent = new Autoscaler({
  loadSpec: async () => parseSpec(await readFile(specFile, "utf8")),
  loadMembers: async (spec) => {
    await engine.write(spec, dir);
    await engine.tofu(dir, ["init", "-input=false", "-no-color"]);
    return engine.loadMembers(spec, dir);
  },
  apply: async (spec, nodes, removes) => {
    await engine.write(spec, dir, nodes);
    await applyGuarded((args) => engine.tofu(dir, args), removes, "autoscaling");
    // A new Vultr node would halt in the Talos installer at its first reboot (vultr-iso.ts). In the
    // background: its ISO goes once the node joins, which takes minutes the loop must not wait.
    if (spec.provider === "vultr" && process.env.VULTR_API_KEY) void detachOnceJoined(spec.name, process.env.VULTR_API_KEY);
  },
  forgetNode,
  attachedVolumes,
  log,
});

// Listened to from the start: the first process of a container ignores the signal otherwise,
// and the pod would take its whole grace period to stop.
let server: ReturnType<typeof createServer> | undefined;
process.on("SIGTERM", () => {
  if (!server) {
    log("stopping before having started");
    process.exit(0);
  }
  log("stopping: waiting for the apply in flight");
  server.tryShutdown(() => undefined);
  void agent.stop().then(() => process.exit(0));
});

await agent.start();
server = createServer(agent);
await listen(server, address);
log(`stardust agent listening on ${address}; autoscaled pools: ${agent.groups().map((g) => `${g.id} (${g.minSize}–${g.maxSize})`).join(", ") || "none"}`);
