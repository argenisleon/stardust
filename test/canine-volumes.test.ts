import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { canineVolumeManifests, DISK_LABEL, RETRY_KEY } from "../src/canine-volumes.js";

const manifests = canineVolumeManifests("stardust") as any[];

test("the rules only match what Canine labels as its own, and every one is bound", () => {
  const policies = manifests.filter((m) => m.kind === "MutatingAdmissionPolicy");
  assert.deepEqual(policies.map((p) => p.metadata.name.replace("stardust-canine-", "")), ["claims", "deployments", "cronjobs", "pods"]);
  for (const p of policies) {
    assert.deepEqual(p.spec.matchConstraints.objectSelector, { matchLabels: { caninemanaged: "true" } });
    assert.ok(manifests.some((m) => m.kind === "MutatingAdmissionPolicyBinding" && m.spec.policyName === p.metadata.name));
  }
});

// ---- Against a real API server, as in Canine: kubectl apply, again and again ----

const config = process.env.STARDUST_TEST_KUBECONFIG;
const kubectl = (args: string[], input?: unknown): string =>
  execFileSync(process.env.STARDUST_KUBECTL ?? "kubectl", ["--kubeconfig", config!, ...args], { encoding: "utf8", input: input === undefined ? undefined : JSON.stringify(input), stdio: ["pipe", "pipe", "pipe"] });
const apply = (o: unknown) => kubectl(["apply", "-f", "-"], o);
const get = (kind: string, name: string, ns: string) => JSON.parse(kubectl(["get", kind, name, "-n", ns, "-o", "json"]));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const labels = (name: string) => ({ caninemanaged: "true", app: name });
const claim = (ns: string, name: string, size = "1Gi", extra: Record<string, unknown> = {}) => ({
  apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name, namespace: ns, labels: { caninemanaged: "true" } },
  spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: size } }, storageClassName: "manual", ...extra },
});
const podSpec = (volumes: string[], extra: Record<string, unknown> = {}) => ({
  containers: [{ name: "c", image: "x", ...(volumes.length ? { volumeMounts: volumes.map((v) => ({ name: v, mountPath: `/${v}` })) } : {}) }],
  ...(volumes.length ? { volumes: volumes.map((v) => ({ name: v, persistentVolumeClaim: { claimName: v } })) } : {}), ...extra,
});
const deployment = (ns: string, name: string, stamp: string, volumes: string[], extra: Record<string, unknown> = {}, own: Record<string, string> = labels(name)) => ({
  apiVersion: "apps/v1", kind: "Deployment", metadata: { name, namespace: ns, labels: own },
  spec: {
    replicas: 2, strategy: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }, selector: { matchLabels: { app: name } },
    template: { metadata: { annotations: { rolloutTimestamp: stamp }, labels: { app: name } }, spec: podSpec(volumes, { securityContext: { fsGroup: 1001 }, ...extra }) },
  },
});
const cronJob = (ns: string, name: string, schedule: string, volumes: string[]) => ({
  apiVersion: "batch/v1", kind: "CronJob", metadata: { name, namespace: ns, labels: labels(name) },
  spec: { schedule, jobTemplate: { spec: { template: { spec: podSpec(volumes, { restartPolicy: "OnFailure" }) } } } },
});
const together = (spec: any) => {
  assert.deepEqual(spec.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution, [{ topologyKey: "kubernetes.io/hostname", labelSelector: { matchLabels: { [DISK_LABEL]: "true" } } }]);
  // So that the scheduler tries again when the old pods are gone.
  assert.deepEqual(spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution, [{ topologyKey: RETRY_KEY, labelSelector: { matchLabels: { [DISK_LABEL]: "true" } } }]);
};

test("Canine's objects, deployed several times, against a real API server", { skip: !config }, async () => {
  const ns = `canine-vol-${Date.now()}`;
  kubectl(["create", "namespace", ns]);
  try {
    // A claim from before the rules.
    for (const kind of ["MutatingAdmissionPolicyBinding", "MutatingAdmissionPolicy"]) kubectl(["delete", kind, "-l", "app.kubernetes.io/managed-by=stardust", "--ignore-not-found"]);
    await pause(3_000);
    apply(claim(ns, "old"));
    assert.equal(get("pvc", "old", ns).spec.storageClassName, "manual");
    apply({ apiVersion: "v1", kind: "List", items: manifests });
    for (let i = 0; i < 30; i++) {
      apply(claim(ns, `probe-${i}`));
      if (get("pvc", `probe-${i}`, ns).spec.storageClassName === "stardust") break;
      await pause(1_000);
    }

    for (let round = 0; round < 3; round++) {
      apply(claim(ns, "old"));
      assert.equal(get("pvc", "old", ns).spec.storageClassName, "manual", "claims that exist keep what they have");
      apply(claim(ns, "data"));
      assert.equal(get("pvc", "data", ns).spec.storageClassName, "stardust");

      apply(deployment(ns, "web", String(round), ["data"]));
      const web = get("deployment", "web", ns).spec;
      assert.deepEqual(web.strategy, { type: "Recreate" });
      assert.deepEqual(web.template.metadata, { annotations: { rolloutTimestamp: String(round) }, labels: { app: "web", [DISK_LABEL]: "true" }, ...(web.template.metadata.creationTimestamp === undefined ? {} : { creationTimestamp: null }) });
      assert.equal(web.replicas, 2);
      assert.equal(web.template.spec.securityContext.fsGroup, 1001);
      together(web.template.spec);

      apply(cronJob(ns, "job", `${round} * * * *`, ["data"]));
      const job = get("cronjob", "job", ns).spec;
      assert.equal(job.schedule, `${round} * * * *`);
      assert.deepEqual(job.jobTemplate.spec.template.metadata.labels, { [DISK_LABEL]: "true" });
      together(job.jobTemplate.spec.template.spec);
      assert.equal(job.jobTemplate.spec.template.spec.securityContext.fsGroup, 1001, "it can write where the services do");

      apply(deployment(ns, "plain", String(round), []));
      const plain = get("deployment", "plain", ns).spec;
      assert.equal(plain.strategy.type, "RollingUpdate", "applications without volumes are left alone");
      assert.equal(plain.template.metadata.labels[DISK_LABEL], undefined);
      assert.equal(plain.template.spec.affinity, undefined);
      apply(cronJob(ns, "plain", "0 * * * *", []));

      apply(deployment(ns, "other", String(round), ["data"], {}, { app: "other" }));
      assert.equal(get("deployment", "other", ns).spec.strategy.type, "RollingUpdate", "what is not Canine's is left alone");
    }

    // A volume added to an application that is already deployed.
    apply(deployment(ns, "plain", "9", ["data"]));
    assert.deepEqual(get("deployment", "plain", ns).spec.strategy, { type: "Recreate" });
    together(get("deployment", "plain", ns).spec.template.spec);

    // An affinity of the user stays.
    const nodeAffinity = { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: "a", operator: "Exists" }] }] } } };
    apply(deployment(ns, "mine", "1", ["data"], { affinity: nodeAffinity }));
    assert.deepEqual(get("deployment", "mine", ns).spec.template.spec.affinity, nodeAffinity);

    // One-off pods, and a claim of another class or without one.
    apply({ apiVersion: "v1", kind: "Pod", metadata: { name: "one", namespace: ns, labels: { caninemanaged: "true", oneoff: "true" } }, spec: podSpec(["data"], { restartPolicy: "Never" }) });
    const one = get("pod", "one", ns);
    assert.equal(one.metadata.labels[DISK_LABEL], "true");
    together(one.spec);
    assert.equal(one.spec.securityContext.fsGroup, 1001);
    apply(deployment(ns, "group", "1", ["data"], { securityContext: { runAsUser: 5, fsGroup: 7 } }));
    assert.deepEqual(get("deployment", "group", ns).spec.template.spec.securityContext, { runAsUser: 5, fsGroup: 7 });
    apply(deployment(ns, "user", "1", ["data"], { securityContext: { runAsUser: 5 } }));
    assert.deepEqual(get("deployment", "user", ns).spec.template.spec.securityContext, { runAsUser: 5, fsGroup: 1001 });
    kubectl(["label", "pod", "one", "-n", ns, "a=b"]);
    apply(claim(ns, "fast", "1Gi", { storageClassName: "fast" }));
    assert.equal(get("pvc", "fast", ns).spec.storageClassName, "fast");
    const { storageClassName: _, ...none } = claim(ns, "none").spec;
    apply({ ...claim(ns, "none"), spec: none });
    assert.notEqual(get("pvc", "none", ns).spec.storageClassName, "manual");
    // The volume Canine writes for the claim is accepted.
    const pv = (path: string) => ({ apiVersion: "v1", kind: "PersistentVolume", metadata: { name: `${ns}-data`, labels: { caninemanaged: "true" } }, spec: { capacity: { storage: "1Gi" }, accessModes: ["ReadWriteOnce"], persistentVolumeReclaimPolicy: "Retain", storageClassName: "manual", hostPath: { path } } });
    apply(pv("/data/volumes/1"));
    apply(pv("/data/volumes/1"));
  } finally {
    kubectl(["delete", "namespace", ns, "--wait=false"]);
    kubectl(["delete", "pv", `${ns}-data`, "--ignore-not-found", "--wait=false"]);
  }
});
