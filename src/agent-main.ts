#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { Autoscaler, createServer, listen } from "./agent.js";
import * as engine from "./engine.js";
import { applyGuarded } from "./rollout.js";
import { parseSpec } from "./spec.js";
import { attachedTo } from "./storage.js";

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
    // A new Vultr node would halt in the Talos installer at its first reboot (vultr-iso.ts).
    if (spec.provider === "vultr" && process.env.VULTR_API_KEY) {
      const { detachIsos } = await import("./vultr-iso.js");
      const done = await detachIsos(spec.name, process.env.VULTR_API_KEY).catch((err: Error) => (log(`could not detach the Talos ISO: ${err.message}`), []));
      if (done.length) log(`detached the Talos ISO from ${done.join(", ")}`);
    }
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
