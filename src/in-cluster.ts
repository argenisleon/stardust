import { readFile } from "node:fs/promises";

/** A patch to send to the Kubernetes API, with the kind of merge it asks for. */
export interface Patch {
  contentType: "application/strategic-merge-patch+json" | "application/merge-patch+json";
  body: unknown;
}

/** Asks the Kubernetes API with the credentials of the pod this runs in. */
export async function kubernetesApi(method: string, url: string, patch?: Patch): Promise<Response> {
  const token = await readFile("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8");
  const host = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
  const headers: Record<string, string> = { authorization: `Bearer ${token.trim()}` };
  if (patch) headers["content-type"] = patch.contentType;
  const res = await fetch(`${host}${url}`, { method, headers, body: patch ? JSON.stringify(patch.body) : undefined, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${method} ${url}: HTTP ${res.status}`);
  return res;
}
