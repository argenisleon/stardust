/**
 * Makes the volumes of Canine use disks.
 *
 * Canine asks for a folder of the node, in a class it does not let you change,
 * mounts the volumes of a project in all of its services, and starts the new
 * version of an application before stopping the old one. A disk works on one
 * node at a time, so with these rules Kubernetes:
 *
 * - gives new claims of Canine a disk (claims that exist keep what they have);
 * - stops the old version of an application with volumes before the new one;
 * - puts everything that uses the volumes of a project on the same node;
 * - lets its scheduled tasks and one-off pods write, as its services can.
 *
 * They only match objects that Canine labels as its own; its add-ons are
 * Helm charts and use the default class by themselves.
 */

type Obj = Record<string, unknown>;

/** On the pods that share the disks of a project. */
export const DISK_LABEL = "stardust.dev/canine-disk";
/**
 * No node has this label, so a rule about it never keeps a pod from a node. But
 * the scheduler only tries a waiting pod again when a pod it rejects is gone,
 * not when a pod it looks for is: without this, after draining a node the new
 * pods keep waiting for the old ones.
 */
export const RETRY_KEY = "stardust.dev/never";
const CANINE_LABEL = "caninemanaged";
/** The group Canine gives the volumes of its services, but not of its tasks. */
const CANINE_GROUP = 1001;
/** The class in Canine's templates. */
const CANINE_CLASS = "manual";

const hasClaim = (podSpec: string) => `has(${podSpec}.volumes) && ${podSpec}.volumes.exists(v, has(v.persistentVolumeClaim))`;

/** CEL names the type of every level by its full path. */
function affinity(path: string[]): string {
  const type = `Object.${path.join(".")}.affinity`;
  const rule = (kind: string, topologyKey: string) => {
    const term = `${type}.${kind}.requiredDuringSchedulingIgnoredDuringExecution`;
    return `${kind}: ${type}.${kind}{requiredDuringSchedulingIgnoredDuringExecution: [
    ${term}{topologyKey: "${topologyKey}", labelSelector: ${term}.labelSelector{matchLabels: {"${DISK_LABEL}": "true"}}}
  ]}`;
  };
  return `[JSONPatch{
  op: "add", path: "/${path.join("/")}/affinity",
  value: ${type}{${rule("podAffinity", "kubernetes.io/hostname")}, ${rule("podAntiAffinity", RETRY_KEY)}}
}]`;
}

/** Nested `Object.a{b: Object.a.b{...}}` expressions. */
function nested(path: string[], inner: (prefix: string) => string): string {
  const build = (i: number, prefix: string): string => {
    if (i === path.length) return inner(prefix);
    const next = `${prefix}.${path[i]}`;
    return `${prefix}{${path[i]}: ${build(i + 1, next)}}`;
  };
  return build(0, "Object");
}

interface Kind {
  name: string;
  group: string;
  resource: string;
  /** Where the pod is described. */
  pod: string[];
}

const KINDS: Kind[] = [
  { name: "deployments", group: "apps", resource: "deployments", pod: ["spec", "template"] },
  { name: "cronjobs", group: "batch", resource: "cronjobs", pod: ["spec", "jobTemplate", "spec", "template"] },
  { name: "pods", group: "", resource: "pods", pod: [] },
];

function policy(name: string, group: string, resource: string, operations: string[], condition: string, mutations: Obj[]): Obj[] {
  const metadata = { name: `stardust-canine-${name}`, labels: { "app.kubernetes.io/managed-by": "stardust" } };
  return [
    {
      apiVersion: "admissionregistration.k8s.io/v1", kind: "MutatingAdmissionPolicy", metadata,
      spec: {
        matchConstraints: {
          objectSelector: { matchLabels: { [CANINE_LABEL]: "true" } },
          resourceRules: [{ apiGroups: [group], apiVersions: ["v1"], resources: [resource], operations }],
        },
        matchConditions: [{ name: "only-with-volumes", expression: condition }],
        // Better no deployment than data on a disk of the node that looks safe and is not.
        failurePolicy: "Fail",
        reinvocationPolicy: "Never",
        mutations,
      },
    },
    { apiVersion: "admissionregistration.k8s.io/v1", kind: "MutatingAdmissionPolicyBinding", metadata, spec: { policyName: metadata.name } },
  ];
}

const jsonPatch = (expression: string): Obj => ({ patchType: "JSONPatch", jsonPatch: { expression } });
const applyConfiguration = (expression: string): Obj => ({ patchType: "ApplyConfiguration", applyConfiguration: { expression } });

export function canineVolumeManifests(storageClass: string): Obj[] {
  const claims = policy(
    "claims", "", "persistentvolumeclaims", ["CREATE", "UPDATE"],
    // The class of a claim cannot change, so deploying again must ask for the one it already has.
    `has(object.spec.storageClassName) && object.spec.storageClassName == "${CANINE_CLASS}" && (request.operation == "CREATE" || oldObject.spec.storageClassName != "${CANINE_CLASS}")`,
    [jsonPatch(`[JSONPatch{op: "replace", path: "/spec/storageClassName", value: request.operation == "CREATE" ? "${storageClass}" : oldObject.spec.storageClassName}]`)],
  );
  const workloads = KINDS.flatMap(({ name, group, resource, pod }) => {
    const podSpec = ["object", ...pod, "spec"].join(".");
    const label = applyConfiguration(nested([...pod, "metadata"], (prefix) => `${prefix}{labels: {"${DISK_LABEL}": "true"}}`));
    // A pod cannot change where it runs; the others can.
    const operations = resource === "pods" ? ["CREATE"] : ["CREATE", "UPDATE"];
    // An affinity written by hand in Canine is respected.
    const together = jsonPatch(`has(${podSpec}.affinity) ? [] : ${affinity([...pod, "spec"])}`);
    const writable = applyConfiguration(
      `has(${podSpec}.securityContext) && has(${podSpec}.securityContext.fsGroup) ? Object{} : ${nested([...pod, "spec", "securityContext"], (prefix) => `${prefix}{fsGroup: ${CANINE_GROUP}}`)}`,
    );
    const recreate = jsonPatch(`[JSONPatch{op: "replace", path: "/spec/strategy", value: Object.spec.strategy{type: "Recreate"}}]`);
    return policy(name, group, resource, operations, hasClaim(podSpec), [label, together, writable, ...(resource === "deployments" ? [recreate] : [])]);
  });
  return [...claims, ...workloads];
}
