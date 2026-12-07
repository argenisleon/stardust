import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { guardManifests } from "./node-guard.js";
import { expandNodes, SpecError, type Spec } from "./spec.js";

/**
 * Volumes on DigitalOcean disks, through its CSI driver.
 *
 * Adapted from the manifests of csi-digitalocean v4.22.0: images pinned by
 * digest, its own namespace, no snapshots, and without the container that
 * deletes a file from the node, which Talos does not have or allow to change.
 *
 * The disks are not in the OpenTofu state, so destroy looks them up by tag.
 */

type Obj = Record<string, unknown>;
type Kubectl = (args: string[], stdin?: string) => Promise<string>;

const DRIVER = "dobs.csi.digitalocean.com";
export const STORAGE = {
  namespace: "stardust-storage",
  driver: DRIVER,
  tokenEnv: "STARDUST_CSI_TOKEN",
  plugin: "ghcr.io/digitalocean-packages/do-csi-plugin:v4.22.0@sha256:0cc6263b1c92516587f64190d07415c76dbe997f4f1f923378feaaf1b28585a2",
  provisioner: "registry.k8s.io/sig-storage/csi-provisioner:v6.3.0@sha256:a4b0b1a37605b7b04a293e136edf7006ec1786a8eb3f4e5a945f81d667dcc371",
  attacher: "registry.k8s.io/sig-storage/csi-attacher:v4.13.0@sha256:d1a26170efed45491074ca4545c81844eee2b9043fb885ac01fb4aed6f8b72d2",
  resizer: "registry.k8s.io/sig-storage/csi-resizer:v2.2.1@sha256:ea1d25e23479000c7e8eeb92d827df66258df4e482ca054c5e7ce3fc0f5c41a5",
  registrar: "registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.18.0@sha256:b7fefd08651f00ac4df1a196ed4c621c2451fbb899297fe9fad9e36c667af0c0",
  usdPerGib: 0.1,
};

/** Not the tag of the machines: DigitalOcean can drop a tag that was just deleted and created again. */
export const volumeTag = (cluster: string): string => `stardust-${cluster}-volumes`;

/** The token for the cluster: never the one that creates machines, which reaches much more. */
export function storageToken(spec: Spec, env: Record<string, string | undefined> = process.env): string {
  const nodes = expandNodes(spec);
  if (nodes.some((n) => n.provider !== "digitalocean")) throw new SpecError("Volumes are only available when every node is on DigitalOcean.");
  if (new Set(nodes.map((n) => n.region)).size > 1) throw new SpecError("Volumes need every node in the same region: a disk cannot move between regions.");
  const token = env[STORAGE.tokenEnv]?.trim();
  if (!token) throw new SpecError(`${STORAGE.tokenEnv} is not set. It is a DigitalOcean token limited to volumes; see docs/volumenes.md.`);
  if (token === env.DIGITALOCEAN_TOKEN?.trim()) throw new SpecError(`${STORAGE.tokenEnv} is the same as DIGITALOCEAN_TOKEN. It is kept in the cluster, so it must be a token limited to volumes.`);
  return token;
}

const { namespace } = STORAGE;
const labels = (app: string) => ({ app, "app.kubernetes.io/managed-by": "stardust" });
const meta = (name: string) => ({ name, namespace, labels: labels(name) });
const RBAC = "rbac.authorization.k8s.io";

function storageClass(name: string, reclaimPolicy: string, isDefault: boolean): Obj {
  return {
    apiVersion: "storage.k8s.io/v1", kind: "StorageClass",
    metadata: { name, labels: labels("csi-do"), annotations: { "storageclass.kubernetes.io/is-default-class": String(isDefault) } },
    provisioner: DRIVER, reclaimPolicy, allowVolumeExpansion: true, volumeBindingMode: "WaitForFirstConsumer",
  };
}

export function storageManifests(spec: Spec, token: string): Obj[] {
  const read = ["get", "list", "watch"];
  const core = [""];
  const csi = ["storage.k8s.io"];
  const socket = { volumeMounts: [{ name: "socket-dir", mountPath: "/csi" }] };
  const sidecar = (name: string, image: string, args: string[]): Obj => ({ name, image, args: ["--csi-address=/csi/csi.sock", "--v=2", ...args], ...socket });
  const apiUrl = "--url=https://api.digitalocean.com/";
  const hostPath = (name: string, p: string, type: string) => ({ name, hostPath: { path: p, type } });
  const account = (name: string): Obj => ({ apiVersion: "v1", kind: "ServiceAccount", metadata: meta(name) });
  return [
    {
      apiVersion: "v1", kind: "Namespace",
      // The node plugin mounts disks on the node, so it is privileged.
      metadata: { name: namespace, labels: { ...labels("csi-do"), "pod-security.kubernetes.io/enforce": "privileged" } },
    },
    { apiVersion: "storage.k8s.io/v1", kind: "CSIDriver", metadata: { name: DRIVER, labels: labels("csi-do") }, spec: { attachRequired: true, podInfoOnMount: true } },
    // Deleting a claim keeps the disk, and its cost, unless the other class was asked for.
    storageClass("stardust", "Retain", true),
    storageClass("stardust-delete", "Delete", false),
    { apiVersion: "v1", kind: "Secret", metadata: meta("csi-do-token"), type: "Opaque", stringData: { "access-token": token } },
    account("csi-do-controller"),
    account("csi-do-node"),
    {
      apiVersion: `${RBAC}/v1`, kind: "ClusterRole", metadata: { name: "stardust-csi-do-controller", labels: labels("csi-do-controller") },
      rules: [
        { apiGroups: core, resources: ["persistentvolumes"], verbs: [...read, "create", "delete", "update", "patch"] },
        { apiGroups: core, resources: ["persistentvolumeclaims"], verbs: [...read, "update"] },
        { apiGroups: core, resources: ["persistentvolumeclaims/status"], verbs: ["update", "patch"] },
        { apiGroups: core, resources: ["nodes"], verbs: read },
        { apiGroups: core, resources: ["events"], verbs: ["list", "watch", "create", "update", "patch"] },
        { apiGroups: csi, resources: ["storageclasses", "csinodes"], verbs: read },
        { apiGroups: csi, resources: ["volumeattachments"], verbs: [...read, "update", "patch"] },
        { apiGroups: csi, resources: ["volumeattachments/status"], verbs: ["patch"] },
      ],
    },
    {
      apiVersion: `${RBAC}/v1`, kind: "ClusterRoleBinding", metadata: { name: "stardust-csi-do-controller", labels: labels("csi-do-controller") },
      roleRef: { apiGroup: RBAC, kind: "ClusterRole", name: "stardust-csi-do-controller" },
      subjects: [{ kind: "ServiceAccount", name: "csi-do-controller", namespace }],
    },
    {
      apiVersion: "apps/v1", kind: "StatefulSet", metadata: meta("csi-do-controller"),
      spec: {
        serviceName: "csi-do", replicas: 1, selector: { matchLabels: { app: "csi-do-controller" } },
        template: {
          metadata: { labels: labels("csi-do-controller") },
          spec: {
            priorityClassName: "system-cluster-critical", serviceAccountName: "csi-do-controller",
            containers: [
              sidecar("csi-provisioner", STORAGE.provisioner, ["--default-fstype=ext4"]),
              sidecar("csi-attacher", STORAGE.attacher, ["--reconcile-sync=30m", "--timeout=2m"]),
              sidecar("csi-resizer", STORAGE.resizer, ["--timeout=30s", "--handle-volume-inuse-error=false"]),
              {
                name: "csi-do-plugin", image: STORAGE.plugin,
                args: ["--endpoint=unix:///csi/csi.sock", "--token=$(DIGITALOCEAN_ACCESS_TOKEN)", apiUrl, "--default-volumes-page-size=200", `--do-tag=${volumeTag(spec.name)}`],
                env: [{ name: "DIGITALOCEAN_ACCESS_TOKEN", valueFrom: { secretKeyRef: { name: "csi-do-token", key: "access-token" } } }],
                ...socket,
              },
            ],
            volumes: [{ name: "socket-dir", emptyDir: {} }],
          },
        },
      },
    },
    {
      apiVersion: "apps/v1", kind: "DaemonSet", metadata: meta("csi-do-node"),
      spec: {
        selector: { matchLabels: { app: "csi-do-node" } },
        template: {
          metadata: {
            labels: labels("csi-do-node"),
            // Cluster Autoscaler evicts it along with the other pods of a node, and then nothing can unmount their disks.
            annotations: { "cluster-autoscaler.kubernetes.io/enable-ds-eviction": "false" },
          },
          spec: {
            // Also while the node is being emptied or is marked for deletion.
            tolerations: [{ operator: "Exists" }],
            // Only the kubelet and the plugin talk here; nothing needs the Kubernetes API.
            priorityClassName: "system-node-critical", serviceAccountName: "csi-do-node", automountServiceAccountToken: false, hostNetwork: true,
            containers: [
              {
                name: "csi-node-driver-registrar", image: STORAGE.registrar,
                args: ["--v=2", "--csi-address=/csi/csi.sock", `--kubelet-registration-path=/var/lib/kubelet/plugins/${DRIVER}/csi.sock`],
                volumeMounts: [{ name: "plugin-dir", mountPath: "/csi" }, { name: "registration-dir", mountPath: "/registration" }],
              },
              {
                // Without a token: it only mounts.
                name: "csi-do-plugin", image: STORAGE.plugin, args: ["--endpoint=unix:///csi/csi.sock", apiUrl],
                securityContext: { privileged: true, allowPrivilegeEscalation: true, capabilities: { add: ["SYS_ADMIN"] } },
                volumeMounts: [
                  { name: "plugin-dir", mountPath: "/csi" },
                  { name: "pods-mount-dir", mountPath: "/var/lib/kubelet", mountPropagation: "Bidirectional" },
                  { name: "device-dir", mountPath: "/dev" },
                ],
              },
            ],
            volumes: [
              hostPath("registration-dir", "/var/lib/kubelet/plugins_registry/", "DirectoryOrCreate"),
              hostPath("plugin-dir", `/var/lib/kubelet/plugins/${DRIVER}`, "DirectoryOrCreate"),
              hostPath("pods-mount-dir", "/var/lib/kubelet", "Directory"),
              hostPath("device-dir", "/dev", ""),
            ],
          },
        },
      },
    },
    // Lets go of the disks of a machine that is powered off, instead of after 6 minutes.
    ...guardManifests("csi-do-token"),
  ];
}

/** Disks still attached to any of these nodes, from a list of VolumeAttachments. */
export function attachedTo(list: string, nodes: string[]): string[] {
  const { items } = JSON.parse(list) as { items: { spec?: { nodeName?: string; source?: { persistentVolumeName?: string } } }[] };
  return items.filter((i) => i.spec?.nodeName && nodes.includes(i.spec.nodeName)).map((i) => `${i.spec!.source?.persistentVolumeName ?? "a disk"} on ${i.spec!.nodeName}`);
}

const markerFile = (dir: string) => path.join(dir, "storage.json");

/** Written before installing, so that destroy looks for disks even when the cluster does not answer. */
export async function markStorage(dir: string, cluster: string): Promise<void> {
  await writeFile(markerFile(dir), JSON.stringify({ cluster }));
}

async function markedCluster(dir: string): Promise<string | undefined> {
  const raw = await readFile(markerFile(dir), "utf8").catch(() => "");
  return raw ? (JSON.parse(raw) as { cluster: string }).cluster : undefined;
}

/** Whether volumes were installed from this folder, by apply, platform or storage. */
export const storageInstalled = async (dir: string): Promise<boolean> => (await markedCluster(dir)) !== undefined;

export async function installStorage(spec: Spec, dir: string, run: Kubectl, env: Record<string, string | undefined> = process.env): Promise<string> {
  const token = storageToken(spec, env);
  await markStorage(dir, spec.name);
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: storageManifests(spec, token) }));
  await run(["rollout", "status", "statefulset/csi-do-controller", "-n", namespace, "--timeout=5m"]);
  await run(["rollout", "status", "daemonset/csi-do-node", "-n", namespace, "--timeout=5m"]);
  return "Volumes are ready. Claims use the class 'stardust', which keeps the disk when the claim is deleted; 'stardust-delete' deletes it.";
}

export interface Volume {
  id: string;
  name: string;
  size_gigabytes: number;
  tags?: string[] | null;
}

export interface VolumeApi {
  list(): Promise<Volume[]>;
  remove(id: string): Promise<void>;
  /** Deletes the tag the disks were found by, once none is left. Never fails. */
  forget?(): Promise<void>;
}

/** Volumes of the cluster, through the DigitalOcean API. */
export function volumeApi(cluster: string, env: Record<string, string | undefined> = process.env, request: typeof fetch = fetch): VolumeApi {
  const token = env[STORAGE.tokenEnv]?.trim() || env.DIGITALOCEAN_TOKEN?.trim();
  const call = async (method: string, rest: string) => {
    if (!token) throw new Error(`${STORAGE.tokenEnv} is not set`);
    const res = await request(`https://api.digitalocean.com/v2/volumes${rest}`, { method, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok && !(method === "DELETE" && res.status === 404)) throw new Error(`DigitalOcean answered HTTP ${res.status} about volumes`);
    return res;
  };
  return {
    async list() {
      const found: Volume[] = [];
      for (let page = 1; ; page++) {
        const body = (await (await call("GET", `?per_page=200&page=${page}`)).json()) as { volumes?: Volume[]; links?: { pages?: { next?: string } } };
        if (!Array.isArray(body.volumes)) throw new Error("DigitalOcean answered something unexpected about volumes");
        found.push(...body.volumes);
        if (!body.links?.pages?.next) break;
      }
      return found.filter((v) => v.tags?.includes(volumeTag(cluster)));
    },
    async remove(id) {
      await call("DELETE", `/${id}`);
    },
    async forget() {
      // With the deploy token: the volumes token cannot delete tags. Left behind, it costs nothing.
      const deploy = env.DIGITALOCEAN_TOKEN?.trim() || token;
      if (!deploy) return;
      await request(`https://api.digitalocean.com/v2/tags/${volumeTag(cluster)}`, { method: "DELETE", headers: { authorization: `Bearer ${deploy}` }, signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
    },
  };
}

export type VolumeChoice = "keep" | "delete" | undefined;

export const describeVolumes = (volumes: Volume[]): string => {
  const gib = volumes.reduce((sum, v) => sum + v.size_gigabytes, 0);
  return [...volumes.map((v) => `- ${v.name} (${v.size_gigabytes} GiB)`), `Together they cost about ${(gib * STORAGE.usdPerGib).toFixed(2)} USD per month.`].join("\n");
};

/**
 * Called before anything is destroyed. Throws when there are disks and nobody
 * said what to do with them, or when it cannot tell. Returns what to do afterwards.
 */
export async function guardVolumes(
  dir: string, spec: Spec | undefined, choice: VolumeChoice, run: Kubectl,
  opts: { api?: (cluster: string) => VolumeApi; sleep?: (ms: number) => Promise<void> } = {},
): Promise<() => Promise<string>> {
  const nothing = async () => "";
  const marked = await markedCluster(dir);
  const cluster = marked ?? (spec && expandNodes(spec).some((n) => n.provider === "digitalocean") ? spec.name : undefined);
  if (!cluster) return nothing;
  if (!marked) {
    // Volumes may have been installed from another computer.
    // A raw request: "get csidriver" first asks the API what kinds it has, which
    // --request-timeout does not cover, and hangs when the cluster is gone.
    const installed = await run(["get", "--raw", `/apis/storage.k8s.io/v1/csidrivers/${DRIVER}`, "--request-timeout=20s"])
      .then((out) => out.trim() !== "", (err: Error) => (/NotFound|not found/i.test(err.message) ? false : undefined));
    if (installed === false) return nothing;
  }
  const api = (opts.api ?? ((c) => volumeApi(c)))(cluster);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let volumes: Volume[];
  try {
    volumes = await api.list();
  } catch (err) {
    if (choice === "keep") return async () => "Warning: the disks of the cluster could not be listed. Any there are were kept, and are still charged.";
    throw new SpecError(`Could not check whether cluster '${cluster}' has disks (${(err as Error).message}). Nothing was destroyed. Set ${STORAGE.tokenEnv}, or add --keep-volumes to go on and leave any disks as they are.`);
  }
  if (volumes.length && !choice) {
    throw new SpecError(`Cluster '${cluster}' has ${volumes.length} disk(s):\n${describeVolumes(volumes)}\nNothing was destroyed. Add --keep-volumes to keep them, still charged, or --delete-volumes to delete them and their data.`);
  }
  // So that destroy can be repeated once the rest of the cluster is gone.
  if (volumes.length && !marked) await markStorage(dir, cluster);
  return async () => {
    // Again: an application may have asked for one meanwhile.
    const now = await api.list().catch((err: Error) => {
      throw new SpecError(`The machines were destroyed, but the disks could not be checked again (${err.message}). Any there are were kept, and are still charged. Run destroy again.`);
    });
    if (!now.length) {
      await api.forget?.();
      await rm(markerFile(dir), { force: true });
      return "";
    }
    if (choice !== "delete") return `Kept ${now.length} disk(s), which are still charged:\n${describeVolumes(now)}`;
    const left: Volume[] = [];
    for (const v of now) {
      // A disk takes a moment to leave a machine that was just deleted.
      for (let attempt = 1; ; attempt++) {
        try {
          await api.remove(v.id);
          break;
        } catch {
          if (attempt === 12) {
            left.push(v);
            break;
          }
          await sleep(5_000);
        }
      }
    }
    if (left.length) throw new SpecError(`The machines were destroyed, but these disks could not be deleted and are still charged:\n${describeVolumes(left)}\nRun destroy again with --delete-volumes.`);
    await api.forget?.();
    await rm(markerFile(dir), { force: true });
    return `Deleted ${now.length} disk(s).`;
  };
}
