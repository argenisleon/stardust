#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { FOLLOW, followedApps, imagePatch, syncApps } from "./deployer.js";
import { authFromDockerConfig, resolveDigest } from "./registry.js";

/** Entry point of the deployer, which runs from the agent image in the namespace of the applications. */

const namespace = process.env.STARDUST_NAMESPACE ?? FOLLOW.namespace;
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
const deployments = `/apis/apps/v1/namespaces/${namespace}/deployments`;

/** Asks the Kubernetes API with the pod's own credentials. */
async function kubernetes(method: string, url: string, body?: unknown): Promise<Response> {
  const token = await readFile("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8");
  const host = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
  const res = await fetch(`${host}${url}`, {
    method,
    headers: { authorization: `Bearer ${token.trim()}`, ...(body ? { "content-type": "application/strategic-merge-patch+json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${method} ${url}: HTTP ${res.status}`);
  return res;
}

/** Read every time: the token can be added or replaced while this runs. */
async function registryAuth() {
  try {
    return authFromDockerConfig(await readFile(FOLLOW.authFile, "utf8"), FOLLOW.registry);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

let stopping = false;
let wake: (() => void) | undefined;
process.on("SIGTERM", () => {
  stopping = true;
  wake?.();
});

log(`stardust deployer following the applications of namespace ${namespace}`);
const problems = new Map<string, string>();
let listing: string | undefined;
while (!stopping) {
  try {
    await syncApps({
      list: async () => followedApps(await (await kubernetes("GET", `${deployments}?labelSelector=${encodeURIComponent(FOLLOW.label)}`)).text()),
      digest: async (image) => resolveDigest(image, await registryAuth()),
      setImage: async (name, image) => void (await kubernetes("PATCH", `${deployments}/${encodeURIComponent(name)}`, imagePatch(image))),
      log,
    }, problems);
    listing = undefined;
  } catch (err) {
    const message = (err as Error).message.split("\n")[0];
    if (message !== listing) log(`could not list the applications: ${message}`);
    listing = message;
  }
  await new Promise<void>((resolve) => {
    wake = resolve;
    setTimeout(resolve, FOLLOW.intervalMs);
  });
}
log("stopped");
process.exit(0);
