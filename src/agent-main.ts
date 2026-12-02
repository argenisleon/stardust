#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { Autoscaler, createServer, listen } from "./agent.js";
import * as engine from "./engine.js";
import { applyGuarded } from "./rollout.js";
import { parseSpec } from "./spec.js";

/** Entry point of the agent container that runs next to Cluster Autoscaler. */

const specFile = process.env.STARDUST_SPEC ?? "/etc/stardust/spec.yaml";
const dir = process.env.STARDUST_WORKDIR ?? "/work";
const address = process.env.STARDUST_LISTEN ?? "127.0.0.1:8086";
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

/** Deletes the Node object of a machine that no longer exists, with the pod's own credentials. */
async function forgetNode(name: string): Promise<void> {
  const token = await readFile("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8");
  const host = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
  const res = await fetch(`${host}/api/v1/nodes/${encodeURIComponent(name)}`, { method: "DELETE", headers: { authorization: `Bearer ${token.trim()}` } });
  if (!res.ok && res.status !== 404) throw new Error(`deleting node ${name}: HTTP ${res.status}`);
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
  },
  forgetNode,
  log,
});

await agent.start();
const server = createServer(agent);
await listen(server, address);
log(`stardust agent listening on ${address}; autoscaled pools: ${agent.groups().map((g) => `${g.id} (${g.minSize}–${g.maxSize})`).join(", ") || "none"}`);

process.on("SIGTERM", () => {
  log("stopping: waiting for the apply in flight");
  server.tryShutdown(() => undefined);
  void agent.stop().then(() => process.exit(0));
});
