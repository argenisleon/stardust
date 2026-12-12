import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { AWS_VOLUME_TAG, clusterVolumes, deleteVolume, deployKey, parseAwsKey } from "./aws.js";
import { diskOf } from "./disks.js";
import { googleToken, parseServiceAccount } from "./google.js";
import { guardManifests, type GuardProvider } from "./node-guard.js";
import { expandNodes, SpecError, type Spec } from "./spec.js";

/**
 * Volumes on the disks of the provider, through its CSI driver: DigitalOcean, Vultr, Google Cloud and AWS.
 *
 * Adapted from the manifests of csi-digitalocean v4.22.0, vultr-csi v0.19.1, gcp-compute-persistent-disk-csi-driver v1.29.1
 * and aws-ebs-csi-driver v1.69.0:
 * images pinned by digest, its own namespace, no snapshots, and without the
 * container that deletes a file from the node, which Talos does not have or
 * allow to change.
 *
 * The disks are not in the OpenTofu state, so destroy looks them up: by tag on
 * DigitalOcean and AWS, by label on Google Cloud, by the name the driver gives them on Vultr, which has no tags.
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

/** How the disks of a cluster are named on Vultr, which is all that tells them from the rest of the account. */
export const vultrVolumePrefix = (cluster: string): string => `stardust-${cluster}-pvc`;
/** Sixteen characters of an id after the prefix, so 'shop' never matches the disks of 'shop-pvc'. */
const vultrVolumeOf = (cluster: string, label: string): boolean =>
  label.startsWith(`${vultrVolumePrefix(cluster)}-`) && /^[0-9a-f-]{16}$/.test(label.slice(vultrVolumePrefix(cluster).length + 1));

/** What differs between the disk drivers of the providers. */
interface Flavor {
  /** In the names of its objects: csi-<id>-controller. */
  id: string;
  label: string;
  driver: string;
  plugin: string;
  /** What a class asks the driver for, which on Vultr depends on the disks of the region. */
  classParameters?: (region: string) => Record<string, string>;
  provisionerArgs: (cluster: string) => string[];
  /** The variable the token is given in, and the arguments of the plugin that uses it. */
  tokenVar: string;
  /** Where the token goes as a file instead, for drivers that read a key file (the variable then holds its path). */
  tokenFile?: string;
  /** More folders of the node that the node plugin needs, as name and path. */
  nodeHostPaths?: [string, string][];
  controllerArgs: (cluster: string) => string[];
  nodeArgs: string[];
  /** The plugin asks the metadata service of the provider where it runs, which only answers the machine. */
  controllerOnHostNetwork: boolean;
  /**
   * The controller, the only part that calls the provider's API, runs on the control plane: a StatefulSet pod on a
   * worker that goes down is not recreated, and with it no disk moves. On Vultr it also matters because a key only
   * works from the addresses its user allows: those of the control plane do not change with the autoscaler.
   */
  controllerOnControlPlane: boolean;
  /** The guard of powered off machines (node-guard.ts), where it knows how to ask about a machine. */
  guard?: GuardProvider;
  /** The plugin takes its mode as its first argument: `controller` or `node`. */
  modeArgument?: boolean;
  /** What the secret of the token holds besides it, for a driver that reads the token as several variables. */
  secretData?: (token: string) => Record<string, string>;
  /** The variables of the controller plugin, instead of the token in tokenVar. */
  controllerEnv?: (secret: string, region: string) => Obj[];
}

const DO_URL = "--url=https://api.digitalocean.com/";
/** The label the Google Cloud driver puts on the disks of a cluster, which destroy finds them by. */
const GCP_VOLUME_LABEL = "stardust-volumes";
const FLAVORS: Partial<Record<Spec["provider"], Flavor>> = {
  digitalocean: {
    id: "do", label: "DigitalOcean", driver: DRIVER, plugin: STORAGE.plugin,
    provisionerArgs: () => [],
    tokenVar: "DIGITALOCEAN_ACCESS_TOKEN",
    controllerArgs: (cluster) => ["--token=$(DIGITALOCEAN_ACCESS_TOKEN)", DO_URL, "--default-volumes-page-size=200", `--do-tag=${volumeTag(cluster)}`],
    nodeArgs: [DO_URL],
    controllerOnHostNetwork: false,
    // Like on Google Cloud: on a worker that goes down it is not recreated, and no disk moves until the guard acts.
    controllerOnControlPlane: true,
    guard: "digitalocean",
  },
  vultr: {
    id: "vultr", label: "Vultr", driver: "block.csi.vultr.com",
    plugin: "docker.io/vultr/vultr-csi:v0.19.1@sha256:e90b94f6eed60ec66cbe4530691c09ee896be7cf40511efa76cb2764ae85bab7",
    classParameters: (region) => ({ storage_type: "block", disk_type: diskOf("vultr", region)?.type ?? "nvme" }),
    // The driver names each disk as its volume, and Vultr has no tags: the name is how destroy finds them.
    provisionerArgs: (cluster) => [`--volume-name-prefix=${vultrVolumePrefix(cluster)}`, "--volume-name-uuid-length=16"],
    tokenVar: "VULTR_API_KEY",
    controllerArgs: () => ["--token=$(VULTR_API_KEY)"],
    nodeArgs: [],
    controllerOnHostNetwork: true,
    controllerOnControlPlane: true,
    guard: "vultr",
  },
  gcp: {
    id: "gcp", label: "Google Cloud", driver: "pd.csi.storage.gke.io",
    plugin: "registry.k8s.io/cloud-provider-gcp/gcp-compute-persistent-disk-csi-driver:v1.29.1@sha256:d62e125a2a38603d2164d7c2c4680817ca3b90ff2726d1e3f6775ee01e6de394",
    classParameters: () => ({ type: "pd-balanced" }),
    provisionerArgs: () => [],
    tokenVar: "GOOGLE_APPLICATION_CREDENTIALS",
    tokenFile: "/etc/stardust-csi/key.json",
    controllerArgs: (cluster) => ["--run-node-service=false", `--extra-labels=${GCP_VOLUME_LABEL}=${cluster}`],
    nodeArgs: ["--run-controller-service=false"],
    // Where the disks appear: udev names them by their Google name, which the plugin looks for.
    nodeHostPaths: [["udev-socket", "/run/udev"], ["sys", "/sys"]],
    // Both ask the metadata server of the machine for the project, the zone and the machine.
    controllerOnHostNetwork: true,
    // A StatefulSet pod on a worker that goes down is never recreated, and with it no disk moves: MySQL stayed
    // down 30 minutes (seen on 2026-12-07). The control plane does not go away with the autoscaler or a crash.
    controllerOnControlPlane: true,
    guard: "gcp",
  },
  aws: {
    id: "aws", label: "AWS", driver: "ebs.csi.aws.com",
    plugin: "public.ecr.aws/ebs-csi-driver/aws-ebs-csi-driver:v1.69.0@sha256:acb9f71ee1735a1b9a67cb68c33047c9977ce7140825f1665442c1a4f712e23a",
    classParameters: () => ({ type: "gp3", "csi.storage.k8s.io/fstype": "ext4" }),
    provisionerArgs: () => [],
    tokenVar: "AWS_SECRET_ACCESS_KEY",
    modeArgument: true,
    // The key kept in the cluster is <id>:<secret> (aws.ts); the driver reads the two variables of every AWS tool.
    secretData: (token): Record<string, string> => {
      const key = parseAwsKey(token);
      return typeof key === "string" ? {} : { key_id: key.id, access_key: key.secret };
    },
    controllerEnv: (secret, region) => [
      { name: "AWS_ACCESS_KEY_ID", valueFrom: { secretKeyRef: { name: secret, key: "key_id" } } },
      { name: "AWS_SECRET_ACCESS_KEY", valueFrom: { secretKeyRef: { name: secret, key: "access_key" } } },
      // Without it the controller asks the machine's metadata, which a pod off the host network may not reach.
      { name: "AWS_REGION", value: region },
      { name: "CSI_NODE_NAME", valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } } },
    ],
    controllerArgs: (cluster) => [`--extra-tags=${AWS_VOLUME_TAG}=${cluster}`, "--logging-format=text", "--v=2"],
    // The node plugin asks the machine's metadata (IMDS) for its instance and zone; it runs on the host network, so it reaches it.
    nodeArgs: ["--csi-mount-point-prefix=/var/lib/kubelet/plugins/kubernetes.io/csi/ebs.csi.aws.com/", "--logging-format=text", "--v=2"],
    controllerOnHostNetwork: false,
    controllerOnControlPlane: true,
    // The guard knows AWS from the agent image after 0.1.x that has src/node-guard-main.ts with AWS: until that image is
    // published and AUTOSCALER.agentImage points to it, a guard here would stop at once ("does not know the provider").
    // Then: guard: "aws", and "aws" in GUARDED (status-advice.ts).
  },
};

const CONTROL_PLANE = "node-role.kubernetes.io/control-plane";
const onControlPlane = { nodeSelector: { [CONTROL_PLANE]: "" }, tolerations: [{ key: CONTROL_PLANE, operator: "Exists", effect: "NoSchedule" }] };

/** The disk driver of the provider of a spec; refuses the providers that have none yet. */
function storageFlavor(spec: Spec): Flavor {
  const flavor = FLAVORS[spec.provider];
  if (!flavor) throw new SpecError("Volumes are only available on DigitalOcean, Vultr, Google Cloud and AWS for now.");
  return flavor;
}

/** The driver whose disks the cluster of a folder may have, when its provider has one. */
const flavorOf = (provider: Spec["provider"] | undefined): Flavor | undefined => (provider ? FLAVORS[provider] : undefined);

/** The credential that creates the machines, by driver: never the one given to the cluster. */
const DEPLOY_TOKEN: Record<string, string> = { do: "DIGITALOCEAN_TOKEN", vultr: "VULTR_API_KEY", gcp: "GOOGLE_CREDENTIALS", aws: "AWS_ACCESS_KEY_ID" };
/** What the token of each driver is, in the words of its provider. */
const TOKEN_KIND: Record<string, { what: string; limited: string }> = {
  do: { what: "token", limited: "a token" },
  vultr: { what: "API key", limited: "the key of a user" },
  gcp: { what: "service account key (JSON)", limited: "the key of a service account" },
  aws: { what: "access key, as <access key id>:<secret access key>", limited: "the key of another IAM user" },
};

/** The token for the cluster: never the one that creates machines, which reaches much more. */
export function storageToken(spec: Spec, env: Record<string, string | undefined> = process.env): string {
  const flavor = storageFlavor(spec);
  const nodes = expandNodes(spec);
  if (new Set(nodes.map((n) => n.region)).size > 1) throw new SpecError("Volumes need every node in the same region: a disk cannot move between regions.");
  const token = env[STORAGE.tokenEnv]?.trim();
  const deploy = DEPLOY_TOKEN[flavor.id]!;
  const kind = TOKEN_KIND[flavor.id]!;
  if (!token) throw new SpecError(`${STORAGE.tokenEnv} is not set. It is a ${flavor.label} ${kind.what} limited to volumes; see docs/volumes.md.`);
  if (token === env[deploy]?.trim()) throw new SpecError(`${STORAGE.tokenEnv} is the same as ${deploy}. It is kept in the cluster, so it must be ${kind.limited} limited to volumes.`);
  if (flavor.id === "aws") awsVolumesKey(token, env);
  return token;
}

/** On AWS the token is a key of another IAM user, given as <id>:<secret>. */
function awsVolumesKey(token: string, env: Record<string, string | undefined>): void {
  const key = parseAwsKey(token);
  if (typeof key === "string") throw new SpecError(`${STORAGE.tokenEnv}: ${key}`);
  if (key.id === env.AWS_ACCESS_KEY_ID?.trim()) throw new SpecError(`${STORAGE.tokenEnv} is the key of AWS_ACCESS_KEY_ID. It is kept in the cluster, so it must be the key of another IAM user, limited to volumes.`);
}

const { namespace } = STORAGE;
const labels = (app: string) => ({ app, "app.kubernetes.io/managed-by": "stardust" });
const meta = (name: string) => ({ name, namespace, labels: labels(name) });
const RBAC = "rbac.authorization.k8s.io";

function storageClass(f: Flavor, region: string, name: string, reclaimPolicy: string, isDefault: boolean): Obj {
  return {
    apiVersion: "storage.k8s.io/v1", kind: "StorageClass",
    metadata: { name, labels: labels(`csi-${f.id}`), annotations: { "storageclass.kubernetes.io/is-default-class": String(isDefault) } },
    provisioner: f.driver, reclaimPolicy, allowVolumeExpansion: true, volumeBindingMode: "WaitForFirstConsumer",
    ...(f.classParameters ? { parameters: f.classParameters(region) } : {}),
  };
}

export function storageManifests(spec: Spec, token: string): Obj[] {
  const read = ["get", "list", "watch"];
  const core = [""];
  const csi = ["storage.k8s.io"];
  const socket = { volumeMounts: [{ name: "socket-dir", mountPath: "/csi" }] };
  const sidecar = (name: string, image: string, args: string[]): Obj => ({ name, image, args: ["--csi-address=/csi/csi.sock", "--v=2", ...args], ...socket });
  const f = storageFlavor(spec);
  const csiName = (part: string) => `csi-${f.id}-${part}`;
  const tokenSecret = csiName("token");
  const hostPath = (name: string, p: string, type: string) => ({ name, hostPath: { path: p, type } });
  const account = (name: string): Obj => ({ apiVersion: "v1", kind: "ServiceAccount", metadata: meta(name) });
  return [
    {
      apiVersion: "v1", kind: "Namespace",
      // The node plugin mounts disks on the node, so it is privileged.
      metadata: { name: namespace, labels: { ...labels(`csi-${f.id}`), "pod-security.kubernetes.io/enforce": "privileged" } },
    },
    { apiVersion: "storage.k8s.io/v1", kind: "CSIDriver", metadata: { name: f.driver, labels: labels(`csi-${f.id}`) }, spec: { attachRequired: true, podInfoOnMount: true } },
    // Deleting a claim keeps the disk, and its cost, unless the other class was asked for.
    storageClass(f, spec.region, "stardust", "Retain", true),
    storageClass(f, spec.region, "stardust-delete", "Delete", false),
    { apiVersion: "v1", kind: "Secret", metadata: meta(tokenSecret), type: "Opaque", stringData: { "access-token": token, ...f.secretData?.(token) } },
    account(csiName("controller")),
    account(csiName("node")),
    {
      apiVersion: `${RBAC}/v1`, kind: "ClusterRole", metadata: { name: `stardust-csi-${f.id}-controller`, labels: labels(csiName("controller")) },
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
      apiVersion: `${RBAC}/v1`, kind: "ClusterRoleBinding", metadata: { name: `stardust-csi-${f.id}-controller`, labels: labels(csiName("controller")) },
      roleRef: { apiGroup: RBAC, kind: "ClusterRole", name: `stardust-csi-${f.id}-controller` },
      subjects: [{ kind: "ServiceAccount", name: csiName("controller"), namespace }],
    },
    {
      apiVersion: "apps/v1", kind: "StatefulSet", metadata: meta(csiName("controller")),
      spec: {
        serviceName: `csi-${f.id}`, replicas: 1, selector: { matchLabels: { app: csiName("controller") } },
        template: {
          metadata: { labels: labels(csiName("controller")) },
          spec: {
            priorityClassName: "system-cluster-critical", serviceAccountName: csiName("controller"),
            ...(f.controllerOnHostNetwork ? { hostNetwork: true, dnsPolicy: "ClusterFirstWithHostNet" } : {}),
            ...(f.controllerOnControlPlane ? onControlPlane : {}),
            containers: [
              sidecar("csi-provisioner", STORAGE.provisioner, ["--default-fstype=ext4", ...f.provisionerArgs(spec.name)]),
              sidecar("csi-attacher", STORAGE.attacher, ["--reconcile-sync=30m", "--timeout=2m"]),
              sidecar("csi-resizer", STORAGE.resizer, ["--timeout=30s", "--handle-volume-inuse-error=false"]),
              {
                name: csiName("plugin"), image: f.plugin,
                args: [...(f.modeArgument ? ["controller"] : []), "--endpoint=unix:///csi/csi.sock", ...f.controllerArgs(spec.name)],
                ...(f.controllerEnv ? { env: f.controllerEnv(tokenSecret, spec.region), ...socket } : f.tokenFile
                  ? {
                    env: [{ name: f.tokenVar, value: f.tokenFile }],
                    volumeMounts: [...socket.volumeMounts, { name: "token", mountPath: path.posix.dirname(f.tokenFile), readOnly: true }],
                  }
                  : { env: [{ name: f.tokenVar, valueFrom: { secretKeyRef: { name: tokenSecret, key: "access-token" } } }], ...socket }),
              },
            ],
            volumes: [
              { name: "socket-dir", emptyDir: {} },
              ...(f.tokenFile ? [{ name: "token", secret: { secretName: tokenSecret, items: [{ key: "access-token", path: path.posix.basename(f.tokenFile) }] } }] : []),
            ],
          },
        },
      },
    },
    {
      apiVersion: "apps/v1", kind: "DaemonSet", metadata: meta(csiName("node")),
      spec: {
        selector: { matchLabels: { app: csiName("node") } },
        template: {
          metadata: {
            labels: labels(csiName("node")),
            // Cluster Autoscaler evicts it along with the other pods of a node, and then nothing can unmount their disks.
            annotations: { "cluster-autoscaler.kubernetes.io/enable-ds-eviction": "false" },
          },
          spec: {
            // Also while the node is being emptied or is marked for deletion.
            tolerations: [{ operator: "Exists" }],
            // Only the kubelet and the plugin talk here; nothing needs the Kubernetes API.
            priorityClassName: "system-node-critical", serviceAccountName: csiName("node"), automountServiceAccountToken: false, hostNetwork: true,
            containers: [
              {
                name: "csi-node-driver-registrar", image: STORAGE.registrar,
                args: ["--v=2", "--csi-address=/csi/csi.sock", `--kubelet-registration-path=/var/lib/kubelet/plugins/${f.driver}/csi.sock`],
                volumeMounts: [{ name: "plugin-dir", mountPath: "/csi" }, { name: "registration-dir", mountPath: "/registration" }],
              },
              {
                // Without a token: it only mounts.
                name: csiName("plugin"), image: f.plugin, args: [...(f.modeArgument ? ["node"] : []), "--endpoint=unix:///csi/csi.sock", ...f.nodeArgs],
                ...(f.modeArgument ? { env: [{ name: "CSI_NODE_NAME", valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } } }] } : {}),
                securityContext: { privileged: true, allowPrivilegeEscalation: true, capabilities: { add: ["SYS_ADMIN"] } },
                volumeMounts: [
                  { name: "plugin-dir", mountPath: "/csi" },
                  { name: "pods-mount-dir", mountPath: "/var/lib/kubelet", mountPropagation: "Bidirectional" },
                  { name: "device-dir", mountPath: "/dev" },
                  ...(f.nodeHostPaths ?? []).map(([name, p]) => ({ name, mountPath: p })),
                ],
              },
            ],
            volumes: [
              hostPath("registration-dir", "/var/lib/kubelet/plugins_registry/", "DirectoryOrCreate"),
              hostPath("plugin-dir", `/var/lib/kubelet/plugins/${f.driver}`, "DirectoryOrCreate"),
              hostPath("pods-mount-dir", "/var/lib/kubelet", "Directory"),
              hostPath("device-dir", "/dev", ""),
              ...(f.nodeHostPaths ?? []).map(([name, p]) => hostPath(name, p, "Directory")),
            ],
          },
        },
      },
    },
    // Lets go of the disks of a machine that is powered off, instead of after 6 minutes.
    ...(f.guard ? guardManifests(tokenSecret, f.guard, spec.region) : []),
  ];
}

/** Disks still attached to any of these nodes, from a list of VolumeAttachments. */
export function attachedTo(list: string, nodes: string[]): string[] {
  const { items } = JSON.parse(list) as { items: { spec?: { nodeName?: string; source?: { persistentVolumeName?: string } } }[] };
  return items.filter((i) => i.spec?.nodeName && nodes.includes(i.spec.nodeName)).map((i) => `${i.spec!.source?.persistentVolumeName ?? "a disk"} on ${i.spec!.nodeName}`);
}

const markerFile = (dir: string) => path.join(dir, "storage.json");

type StorageProvider = Spec["provider"];
interface Marker {
  cluster: string;
  /** Missing in the folders written before Vultr had volumes: DigitalOcean. */
  provider?: StorageProvider;
  /** Where the disks are, for a provider whose API is asked by region (AWS). */
  region?: string;
}

/** Written before installing, so that destroy looks for disks even when the cluster does not answer. */
export async function markStorage(dir: string, cluster: string, provider: StorageProvider = "digitalocean", region?: string): Promise<void> {
  await writeFile(markerFile(dir), JSON.stringify({ cluster, provider, region }));
}

/** The region of the disks of a folder: what was written when they were installed, else the region of its spec. */
export const storageRegion = async (dir: string, spec?: Spec): Promise<string | undefined> => (await marker(dir))?.region ?? spec?.region;

async function marker(dir: string): Promise<Marker | undefined> {
  const raw = await readFile(markerFile(dir), "utf8").catch(() => "");
  // SAFETY: written by markStorage.
  return raw ? (JSON.parse(raw) as Marker) : undefined;
}

const markedCluster = async (dir: string): Promise<string | undefined> => (await marker(dir))?.cluster;

/** Where the disks of the cluster of a folder are: what was written when they were installed, else the provider of its spec. */
export async function storageProvider(dir: string, spec?: Spec): Promise<StorageProvider> {
  return (await marker(dir))?.provider ?? spec?.provider ?? "digitalocean";
}

/** Whether volumes were installed from this folder, by apply, platform or storage. */
export const storageInstalled = async (dir: string): Promise<boolean> => (await markedCluster(dir)) !== undefined;

/**
 * What the user must still do for the disks to work, or "". On Vultr the driver calls the API from the
 * nodes, and a key only works from the addresses its user allows: until they are there, claims stay
 * Pending. Never fails: a cluster that does not answer gets the advice without the addresses.
 */
export async function storageAdvice(spec: Spec, run: Kubectl, env: Record<string, string | undefined> = process.env): Promise<string> {
  // With the setup key, apply allows the nodes itself (vultr-setup.ts).
  if (spec.provider !== "vultr" || env.STARDUST_VULTR_SETUP_KEY?.trim()) return "";
  // The controller, the only part that calls Vultr, runs on the control plane (controllerOnControlPlane).
  const out = await run(["get", "nodes", "-l", CONTROL_PLANE, "-o", "jsonpath={.items[*].status.addresses[?(@.type==\"InternalIP\")].address}", "--request-timeout=20s"]).catch(() => "");
  const addresses = out.split(/\s+/).filter(Boolean).sort().map((a) => `${a}/32`);
  const which = addresses.length ? addresses.join(", ") : "the address of every control plane node";
  return `The disk controller calls Vultr from the control plane: in Access Control of the Vultr user of ${STORAGE.tokenEnv}, allow ${which}. Until then no disk is created (claims stay Pending). Nodes the autoscaler adds need nothing; a control plane node replaced does. If stardust made that user (vultr-setup), run vultr-setup instead: it allows them.`;
}

export async function installStorage(spec: Spec, dir: string, run: Kubectl, env: Record<string, string | undefined> = process.env): Promise<string> {
  const token = storageToken(spec, env);
  await markStorage(dir, spec.name, spec.provider, spec.region);
  await run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: storageManifests(spec, token) }));
  const { id } = storageFlavor(spec);
  await run(["rollout", "status", `statefulset/csi-${id}-controller`, "-n", namespace, "--timeout=5m"]);
  await run(["rollout", "status", `daemonset/csi-${id}-node`, "-n", namespace, "--timeout=5m"]);
  const advice = await storageAdvice(spec, run, env);
  return `Volumes are ready. Claims use the class 'stardust', which keeps the disk when the claim is deleted; 'stardust-delete' deletes it.${advice ? `\n${advice}` : ""}`;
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

interface VultrBlock {
  id: string;
  label: string;
  size_gb: number;
}

/** Volumes of the cluster on Vultr, told from the rest of the account by the name the driver gave them. */
function vultrVolumeApi(cluster: string, env: Record<string, string | undefined>, request: typeof fetch): VolumeApi {
  const key = env[STORAGE.tokenEnv]?.trim() || env.VULTR_API_KEY?.trim();
  const call = async (method: string, rest: string) => {
    if (!key) throw new Error(`${STORAGE.tokenEnv} is not set`);
    const res = await request(`https://api.vultr.com/v2/blocks${rest}`, { method, headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok && !(method === "DELETE" && res.status === 404)) throw new Error(`Vultr answered HTTP ${res.status} about volumes`);
    return res;
  };
  return {
    async list() {
      const found: VultrBlock[] = [];
      for (let cursor = ""; ; ) {
        // SAFETY: the shape of the list of blocks of the Vultr API v2; anything else is refused below.
        const body = (await (await call("GET", `?per_page=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)).json()) as { blocks?: VultrBlock[]; meta?: { links?: { next?: string } } };
        if (!Array.isArray(body.blocks)) throw new Error("Vultr answered something unexpected about volumes");
        found.push(...body.blocks);
        cursor = body.meta?.links?.next ?? "";
        if (!cursor) break;
      }
      return found.filter((b) => vultrVolumeOf(cluster, b.label)).map((b) => ({ id: b.id, name: b.label, size_gigabytes: b.size_gb }));
    },
    async remove(id) {
      await call("DELETE", `/${id}`);
    },
  };
}

interface GoogleDisk {
  name: string;
  sizeGb: string;
  zone: string;
}

/** Volumes of the cluster on Google Cloud, by the label its driver puts on them; the id is zone/name. */
function googleVolumeApi(cluster: string, env: Record<string, string | undefined>, request: typeof fetch): VolumeApi {
  const text = env[STORAGE.tokenEnv]?.trim() || env.GOOGLE_CREDENTIALS?.trim();
  const call = async (method: string, rest: string) => {
    const key = text ? parseServiceAccount(text) : `${STORAGE.tokenEnv} is not set`;
    if (typeof key === "string") throw new Error(key);
    const project = env.GOOGLE_PROJECT?.trim() || key.project_id;
    if (!project) throw new Error("GOOGLE_PROJECT is not set");
    const token = await googleToken(key, request);
    const res = await request(`https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(project)}${rest}`, { method, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok && !(method === "DELETE" && res.status === 404)) throw new Error(`Google answered HTTP ${res.status} about disks`);
    return res;
  };
  return {
    async list() {
      const filter = encodeURIComponent(`labels.${GCP_VOLUME_LABEL}=${cluster}`);
      const found: GoogleDisk[] = [];
      for (let page = ""; ; ) {
        // SAFETY: the shape of disks.aggregatedList of the Compute Engine API v1; anything else is refused below.
        const body = (await (await call("GET", `/aggregated/disks?filter=${filter}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`)).json()) as { items?: Record<string, { disks?: GoogleDisk[] }>; nextPageToken?: string };
        if (typeof body.items !== "object") throw new Error("Google answered something unexpected about disks");
        for (const scope of Object.values(body.items)) found.push(...(scope.disks ?? []));
        page = body.nextPageToken ?? "";
        if (!page) break;
      }
      return found.map((d) => ({ id: `${d.zone.split("/").pop()}/${d.name}`, name: d.name, size_gigabytes: Number(d.sizeGb) }));
    },
    async remove(id) {
      const [zone, name] = id.split("/");
      await call("DELETE", `/zones/${zone}/disks/${name}`);
    },
  };
}

/** Volumes of the cluster on AWS, by the tag the EBS driver puts on them; with the volumes key, or else the deploy key. */
function awsVolumeApi(cluster: string, env: Record<string, string | undefined>, request: typeof fetch, region: string): VolumeApi {
  const key = () => {
    const own = env[STORAGE.tokenEnv]?.trim() ? parseAwsKey(env[STORAGE.tokenEnv]!) : deployKey(env);
    if (!own || typeof own === "string") throw new Error(typeof own === "string" ? `${STORAGE.tokenEnv}: ${own}` : `${STORAGE.tokenEnv} is not set`);
    return own;
  };
  return {
    list: async () => (await clusterVolumes(key(), region, cluster, request)).map((v) => ({ id: v.id, name: v.id, size_gigabytes: v.size })),
    remove: (id) => deleteVolume(key(), region, id, request),
  };
}

/** Volumes of the cluster, through the API of its provider. */
export function volumeApi(cluster: string, env: Record<string, string | undefined> = process.env, request: typeof fetch = fetch, provider: StorageProvider = "digitalocean", region = ""): VolumeApi {
  if (provider === "aws") return awsVolumeApi(cluster, env, request, region);
  if (provider === "gcp") return googleVolumeApi(cluster, env, request);
  return provider === "vultr" ? vultrVolumeApi(cluster, env, request) : digitalOceanVolumeApi(cluster, env, request);
}

function digitalOceanVolumeApi(cluster: string, env: Record<string, string | undefined>, request: typeof fetch): VolumeApi {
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

export const describeVolumes = (volumes: Volume[], usdPerGib = STORAGE.usdPerGib): string => {
  const gib = volumes.reduce((sum, v) => sum + v.size_gigabytes, 0);
  return [...volumes.map((v) => `- ${v.name} (${v.size_gigabytes} GiB)`), `Together they cost about ${(gib * usdPerGib).toFixed(2)} USD per month.`].join("\n");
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
  const provider = await storageProvider(dir, spec);
  // A folder marked before Vultr had volumes is DigitalOcean's.
  const flavor = flavorOf(provider) ?? FLAVORS.digitalocean!;
  const cluster = marked ?? (spec && flavorOf(spec.provider) ? spec.name : undefined);
  if (!cluster) return nothing;
  if (!marked) {
    // Volumes may have been installed from another computer.
    // A raw request: "get csidriver" first asks the API what kinds it has, which
    // --request-timeout does not cover, and hangs when the cluster is gone.
    const installed = await run(["get", "--raw", `/apis/storage.k8s.io/v1/csidrivers/${flavor.driver}`, "--request-timeout=20s"])
      .then((out) => out.trim() !== "", (err: Error) => (/NotFound|not found/i.test(err.message) ? false : undefined));
    if (installed === false) return nothing;
  }
  const region = await storageRegion(dir, spec);
  const api = (opts.api ?? ((c) => volumeApi(c, undefined, undefined, provider, region)))(cluster);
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
  if (volumes.length && !marked) await markStorage(dir, cluster, provider, region);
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
