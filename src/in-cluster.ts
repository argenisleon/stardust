import { readFile } from "node:fs/promises";

/** A body to send to the Kubernetes API: an object to create, or a patch with the kind of merge it asks for. */
export interface Patch {
  contentType: "application/json" | "application/strategic-merge-patch+json" | "application/merge-patch+json";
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

/**
 * Runs `round` every `ms` until the pod is told to stop, saying each new
 * failure once, and exits when done.
 */
export async function runRounds(round: () => Promise<void>, ms: number, log: (message: string) => void, what: string): Promise<never> {
  const state = { stopping: false, wake: undefined as (() => void) | undefined, last: undefined as string | undefined };
  process.on("SIGTERM", () => {
    state.stopping = true;
    state.wake?.();
  });
  while (!state.stopping) {
    try {
      await round();
      state.last = undefined;
    } catch (err) {
      const message = (err as Error).message.split("\n")[0];
      if (message !== state.last) log(`could not ${what}: ${message}`);
      state.last = message;
    }
    await new Promise<void>((resolve) => {
      state.wake = resolve;
      setTimeout(resolve, ms);
    });
  }
  log("stopped");
  process.exit(0);
}
