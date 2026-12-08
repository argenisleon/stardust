import { APPS } from "../apps.js";
import type { Kubectl } from "../ingress.js";
import { SpecError } from "../spec.js";
import { MIRRORS, type Mirror } from "./registry.js";

/**
 * Filling the registry of a cache with the images a running cluster uses. The
 * registry only keeps what a node pulled through it, and the nodes of a
 * cluster that existed before it already have their images: without this, the
 * registry would stay empty until a node is replaced, and a redeploy would
 * still need the registries themselves.
 *
 * A job in the cluster asks the registry for every image of its nodes, layer
 * by layer, so the registry fetches and keeps them. The data goes from the
 * registries to the cache, not through the computer that runs stardust.
 */

export interface FillInput extends Mirror {
  images: string[];
  /** The port of the mirror of each registry. */
  ports: Record<string, number>;
  /** The architecture of the nodes, as images name it: amd64. */
  arch: string;
}

export interface FillResult {
  kept: string[];
  /** Not in the registry: private (it mirrors without credentials), gone from its registry, or of a registry it does not mirror. */
  missing: { image: string; why: string }[];
}

/**
 * Asks the registry for each image: its manifest, the one of this architecture
 * when it is a list, and every layer. Runs inside the job as text (`fillCommand`),
 * so it uses nothing from outside itself.
 */
export async function fill(input: FillInput, request: typeof fetch = fetch): Promise<FillResult> {
  const accept = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
  const authorization = `Basic ${btoa(`${input.username}:${input.password}`)}`;
  const result: FillResult = { kept: [], missing: [] };
  const get = async (url: string, headers: Record<string, string> = {}) => {
    const res = await request(url, { headers: { authorization, ...headers }, tls: { ca: input.ca }, signal: AbortSignal.timeout(900_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  };
  /** Where an image is in the registry: the address of its repository there, and its tag or digest. */
  const place = (image: string) => {
    const slash = image.indexOf("/");
    const port = input.ports[image.slice(0, slash)];
    if (!port) throw new Error("its registry is not mirrored");
    const rest = image.slice(slash + 1);
    const at = rest.indexOf("@");
    const repo = (at >= 0 ? rest.slice(0, at) : rest).replace(/:[^/:]+$/, "");
    const reference = at >= 0 ? rest.slice(at + 1) : (/:([^/:]+)$/.exec(rest)?.[1] ?? "latest");
    return { base: `https://${input.address}:${port}/v2/${repo}`, reference };
  };
  /** The manifest of the image for this architecture: the one named, or the one a list points to. */
  const manifestOf = async (base: string, reference: string) => {
    const manifest = await (await get(`${base}/manifests/${reference}`, { accept })).json();
    if (!Array.isArray(manifest.manifests)) return manifest;
    const mine = manifest.manifests.find((m: { platform?: { os?: string; architecture?: string } }) => m.platform?.os === "linux" && m.platform.architecture === input.arch);
    if (!mine) throw new Error(`no linux/${input.arch} image in it`);
    return (await get(`${base}/manifests/${mine.digest}`, { accept })).json();
  };
  const keep = async (image: string) => {
    const { base, reference } = place(image);
    const manifest = await manifestOf(base, reference);
    const blobs: string[] = [manifest.config?.digest, ...(manifest.layers ?? []).map((l: { digest: string }) => l.digest)].filter(Boolean);
    for (const digest of blobs) {
      const res = await get(`${base}/blobs/${digest}`);
      // Read to the end, and thrown away: the registry keeps what it sends.
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) void chunk;
    }
  };
  for (const image of input.images) {
    try {
      await keep(image);
      result.kept.push(image);
    } catch (err) {
      result.missing.push({ image, why: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

const MARK = "STARDUST_FILL ";
/** What the job runs with Bun: the function above, with its input from the environment. */
const fillCommand = (): string => `(${fill.toString()})(JSON.parse(process.env.FILL)).then((r) => console.log(${JSON.stringify(MARK)} + JSON.stringify(r)))`;

/** The images the nodes of a cluster hold, each by its most exact name: with its digest when the node knows it. */
export function nodeImages(nodesJson: string): { images: string[]; arch: string } {
  // SAFETY: the JSON of `kubectl get nodes`; a node without images or architecture counts as none.
  const nodes = (JSON.parse(nodesJson) as { items?: { status?: { images?: { names?: string[] }[]; nodeInfo?: { architecture?: string } } }[] }).items ?? [];
  const images = new Set<string>();
  for (const node of nodes) {
    for (const { names = [] } of node.status?.images ?? []) {
      // Both the name with its tag and the one with its digest are listed: the digest is what a node asks for when the spec pins it.
      const exact = names.find((n) => n.includes("@sha256:")) ?? names[0];
      if (exact) images.add(exact);
    }
  }
  return { images: [...images].sort(), arch: nodes[0]?.status?.nodeInfo?.architecture ?? "amd64" };
}

const JOB = "stardust-cache-fill";
const NAMESPACE = "kube-system";

/** The job and the secret with its input: the password of the registry is not in the job itself. */
export function fillManifests(input: FillInput): Record<string, unknown>[] {
  const meta = { name: JOB, namespace: NAMESPACE, labels: { "app.kubernetes.io/managed-by": "stardust" } };
  return [
    { apiVersion: "v1", kind: "Secret", metadata: meta, type: "Opaque", stringData: { FILL: JSON.stringify(input) } },
    {
      apiVersion: "batch/v1", kind: "Job", metadata: meta,
      spec: {
        backoffLimit: 0, ttlSecondsAfterFinished: 3600, activeDeadlineSeconds: 3600,
        template: {
          spec: {
            restartPolicy: "Never",
            containers: [{
              name: "fill", image: APPS.image, command: ["bun", "-e", fillCommand()],
              env: [{ name: "FILL", valueFrom: { secretKeyRef: { name: JOB, key: "FILL" } } }],
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "512Mi" } },
            }],
          },
        },
      },
    },
  ];
}

/** What the fill would do, without doing it: the images of the cluster the registry mirrors, and those it does not. */
export async function previewFill(run: Kubectl): Promise<{ images: string[]; arch: string; others: string[] }> {
  const { images, arch } = nodeImages(await run(["get", "nodes", "-o", "json"]));
  const mirrored = (i: string) => MIRRORS.some((m) => i.startsWith(`${m.host}/`));
  return { images: images.filter(mirrored), arch, others: images.filter((i) => !mirrored(i)) };
}

/** Runs the job in the cluster and waits for it: up to an hour. Returns what it says, one line per kind of result. */
export async function fillCache(m: Mirror, run: Kubectl, log: (message: string) => void = () => {}): Promise<string[]> {
  const { images, arch, others } = await previewFill(run);
  if (!images.length) throw new SpecError("The nodes of this cluster hold no image of a registry the cache mirrors.");
  const input: FillInput = { ...m, images, arch, ports: Object.fromEntries(MIRRORS.map((r) => [r.host, r.port])) };
  await run(["delete", "job,secret", JOB, "-n", NAMESPACE, "--ignore-not-found"]);
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: fillManifests(input) }));
  log(`Asking the registry for ${images.length} images of the cluster`);
  try {
    await run(["wait", `job/${JOB}`, "-n", NAMESPACE, "--for=condition=complete", "--timeout=60m"]);
  } catch (err) {
    const logs = await run(["logs", `job/${JOB}`, "-n", NAMESPACE, "--tail=20"]).catch(() => "");
    throw new SpecError(`The job that fills the cache did not end: ${(err as Error).message.split("\n")[0]}\n${logs}`.trim());
  } finally {
    await run(["delete", "secret", JOB, "-n", NAMESPACE, "--ignore-not-found"]).catch(() => undefined);
  }
  const line = (await run(["logs", `job/${JOB}`, "-n", NAMESPACE])).split("\n").find((l) => l.startsWith(MARK));
  if (!line) throw new SpecError("The job that fills the cache ended without saying what it kept.");
  // SAFETY: the job prints the result of `fill` after its mark.
  const result = JSON.parse(line.slice(MARK.length)) as FillResult;
  return [
    `The registry keeps ${result.kept.length} of the ${images.length} images the nodes of this cluster hold.`,
    ...(result.missing.length ? [`Not kept, so a node pulls them from their registry: ${result.missing.map((x) => `${x.image.split("@")[0]} (${x.why})`).join("; ")}. A private image is never kept: the registry mirrors without credentials.`] : []),
    ...(others.length ? [`Of registries the cache does not mirror: ${others.map((i) => i.split("@")[0]).join(", ")}.`] : []),
  ];
}
