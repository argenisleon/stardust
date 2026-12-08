import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * A load balancer in front of the Kubernetes API can take minutes to answer after OpenTofu creates it, while
 * the control plane already does: on Google Cloud the API answered on a control plane node 2 s after OpenTofu
 * ended and through the global load balancer 2 minutes later (seen on 2026-12-08), all that time apply waiting.
 * Meanwhile stardust talks to a control plane node directly (adminCidrs may reach port 6443 of the nodes, and
 * the certificate of the API names their addresses), and puts the load balancer back when it answers.
 */

/** Kept in the folder of the cluster while the kubeconfig points at a node: the address it had. */
const MARK = "api-direct";

export interface Outputs {
  api_endpoint?: { value?: string };
  nodes?: { value?: Record<string, string> };
}

export interface Endpoint {
  /** The kubeconfig of the cluster. */
  file: string;
  /** Whether the API answers with the kubeconfig as it is now. */
  answers: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** The kubeconfig with another address of the API. */
export const withServer = (kubeconfig: string, url: string): string => kubeconfig.replace(/^(\s*server:\s*).*$/m, `$1${url}`);
const serverOf = (kubeconfig: string): string | undefined => /^\s*server:\s*(\S+)/m.exec(kubeconfig)?.[1];

/** The control plane nodes to try directly, when the API goes through a load balancer. None without one. */
export function directAddresses(outputs: Outputs): string[] {
  const endpoint = outputs.api_endpoint?.value ?? "";
  const nodes = Object.entries(outputs.nodes?.value ?? {}).filter(([name]) => /-cp-\d+$/.test(name)).map(([, ip]) => ip);
  return nodes.some((ip) => endpoint.includes(`//${ip}:`)) ? [] : nodes.map((ip) => `https://${ip}:6443`);
}

/**
 * Waits until the API answers, through the load balancer or, until it does, a control plane node directly.
 * Returns whether it answered within the time given.
 */
export async function reachApi(e: Endpoint, outputs: Outputs, timeoutMs = 5 * 60_000): Promise<boolean> {
  const { sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), now = Date.now } = e;
  const original = await readFile(e.file, "utf8");
  const balancer = serverOf(original);
  const direct = directAddresses(outputs);
  const deadline = now() + timeoutMs;
  for (;;) {
    if (await e.answers()) return true;
    for (const url of direct) {
      await writeFile(e.file, withServer(original, url), { mode: 0o600 });
      if (await e.answers()) {
        await writeFile(path.join(path.dirname(e.file), MARK), balancer ?? "");
        return true;
      }
    }
    await writeFile(e.file, original, { mode: 0o600 });
    if (now() >= deadline) return false;
    await sleep(5_000);
  }
}

/**
 * Puts the load balancer back in the kubeconfig once it answers, waiting up to `timeoutMs`. Returns what to
 * tell the user, or "" when there was nothing to put back or it was put back.
 */
export async function restoreBalancer(e: Endpoint, timeoutMs = 0): Promise<string> {
  const mark = path.join(path.dirname(e.file), MARK);
  const balancer = (await readFile(mark, "utf8").catch(() => "")).trim();
  if (!balancer) return "";
  const { sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), now = Date.now } = e;
  const direct = await readFile(e.file, "utf8");
  await writeFile(e.file, withServer(direct, balancer), { mode: 0o600 });
  for (const deadline = now() + timeoutMs; ; await sleep(5_000)) {
    if (await e.answers()) {
      await rm(mark, { force: true });
      return "";
    }
    if (now() >= deadline) break;
  }
  await writeFile(e.file, direct, { mode: 0o600 });
  return `Warning: the load balancer of the API (${balancer}) does not answer yet; the kubeconfig of this folder points at ${serverOf(direct)}, a control plane node, until a plan or apply finds the balancer answering (usually a few minutes).`;
}
