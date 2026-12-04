import { randomBytes } from "node:crypto";
import { BACKUP, backupManifests, type BackupConfig } from "./backup.js";
import { budgetManifests } from "./budgets.js";
import { kubectl as clusterKubectl } from "./engine.js";
import { makeNode, SpecError, type Spec } from "./spec.js";

/**
 * Installs Canine (https://github.com/CanineHQ/canine), which builds and
 * deploys applications from GitHub repositories, in a running cluster.
 *
 * Canine's own chart is not used: it asks the cloud for a load balancer and a
 * volume, which stardust clusters do not provide, and its database has a fixed
 * password. Canine recognises the ingress, cert-manager and metrics-server it
 * finds here and does not install its own.
 */

type Obj = Record<string, unknown>;
export type Kubectl = (args: string[], stdin?: string) => Promise<string>;

export const CANINE = {
  namespace: "canine",
  /** Apart from the panel, because its volume on the node needs a privileged namespace. */
  dbNamespace: "canine-db",
  /** Where Canine builds images; BuildKit runs privileged. The name is Canine's default. */
  buildNamespace: "canine-k8s-builder",
  ingressNamespace: "stardust-ingress",
  // Canine publishes no versions, so the image is pinned by digest (main, 2026-11-25).
  image: "ghcr.io/caninehq/canine@sha256:ed6057a016344720372313afde9cde44da1779f9db44c8952cffaedfb27d755d",
  postgresImage: "docker.io/library/postgres:16-bookworm@sha256:878977a5fe8d75ba7eab7610e4cf7e0c8626a683d89b3f9da965b8ceba952a09",
  traefikImage: "docker.io/library/traefik:v3.8.0@sha256:00c9734983e74ae35a1fc18eaee9e9da13f3dde95c4e45b3b8c3b60e0dbd2d17",
  certManager: "https://github.com/cert-manager/cert-manager/releases/download/v1.21.3/cert-manager.yaml",
  /** Node ports a pool load balancer must send 80 and 443 to. */
  httpPort: 30080,
  httpsPort: 30443,
};

export interface CanineSecrets {
  secretKeyBase: string;
  dbPassword: string;
}

/** The secrets of an earlier install are kept: new ones would lock Canine out of its own database. */
export async function loadSecrets(run: Kubectl): Promise<CanineSecrets> {
  const raw = await run(["get", "secret", "canine", "-n", CANINE.namespace, "--ignore-not-found", "-o", "json"]);
  if (!raw.trim()) return { secretKeyBase: randomBytes(64).toString("hex"), dbPassword: randomBytes(24).toString("hex") };
  const data = (JSON.parse(raw) as { data?: Record<string, string> }).data ?? {};
  const read = (key: string) => {
    if (!data[key]) throw new SpecError(`The secret canine/canine exists but has no '${key}'; it was not created by stardust.`);
    return Buffer.from(data[key], "base64").toString("utf8");
  };
  return { secretKeyBase: read("secret-key-base"), dbPassword: read("db-password") };
}

const labels = (name: string) => ({ "app.kubernetes.io/name": name, "app.kubernetes.io/managed-by": "stardust" });
const namespace = (name: string, level: "baseline" | "privileged" | "restricted"): Obj => ({
  apiVersion: "v1", kind: "Namespace", metadata: { name, labels: { "pod-security.kubernetes.io/enforce": level } },
});

export function canineManifests(spec: Spec, secrets: CanineSecrets): Obj[] {
  const { namespace: ns, dbNamespace, buildNamespace } = CANINE;
  const meta = (name: string, inNs = ns) => ({ name, namespace: inNs, labels: labels(name) });
  const dbUrl = `postgres://postgres:${secrets.dbPassword}@canine-postgres.${dbNamespace}.svc:5432/canine_production`;
  const env = [
    { name: "DATABASE_URL", valueFrom: { secretKeyRef: { name: "canine", key: "database-url" } } },
    { name: "SECRET_KEY_BASE", valueFrom: { secretKeyRef: { name: "canine", key: "secret-key-base" } } },
    { name: "BOOT_MODE", value: "cluster" },
    { name: "ONBOARDING_METHOD", value: "normal" },
    { name: "PORT", value: "3000" },
    // Only reached through a port-forward: whoever opens it first becomes its administrator.
    { name: "APP_HOST", value: "http://localhost:3000" },
  ];
  const deployment = (name: string, container: Obj, replicas = 1): Obj => ({
    apiVersion: "apps/v1", kind: "Deployment", metadata: meta(name),
    spec: {
      replicas, strategy: { type: "Recreate" },
      selector: { matchLabels: { "app.kubernetes.io/name": name } },
      template: { metadata: { labels: labels(name) }, spec: { serviceAccountName: "canine", containers: [{ name, image: CANINE.image, env, ...container }] } },
    },
  });

  return [
    namespace(ns, "baseline"),
    namespace(dbNamespace, "privileged"),
    namespace(buildNamespace, "privileged"),
    { apiVersion: "v1", kind: "ServiceAccount", metadata: meta("canine") },
    // What Canine's own chart grants: it creates namespaces and deploys anything in them.
    { apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: { name: "canine", labels: labels("canine") }, rules: [{ apiGroups: ["*"], resources: ["*"], verbs: ["*"] }] },
    {
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRoleBinding", metadata: { name: "canine", labels: labels("canine") },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "canine" }, subjects: [{ kind: "ServiceAccount", name: "canine", namespace: ns }],
    },
    { apiVersion: "v1", kind: "Secret", metadata: meta("canine"), type: "Opaque", stringData: { "secret-key-base": secrets.secretKeyBase, "db-password": secrets.dbPassword, "database-url": dbUrl } },
    { apiVersion: "v1", kind: "Secret", metadata: meta("canine-postgres", dbNamespace), type: "Opaque", stringData: { password: secrets.dbPassword } },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata: meta("canine-postgres", dbNamespace),
      spec: {
        replicas: 1, strategy: { type: "Recreate" },
        selector: { matchLabels: { "app.kubernetes.io/name": "canine-postgres" } },
        template: {
          metadata: { labels: labels("canine-postgres") },
          spec: {
            automountServiceAccountToken: false,
            // Its data lives on this machine, which neither the autoscaler nor a rollout ever deletes.
            nodeSelector: { "kubernetes.io/hostname": makeNode(spec.name, "cp", spec, 1, spec.controlPlane.size).name },
            tolerations: [{ key: "node-role.kubernetes.io/control-plane", operator: "Exists", effect: "NoSchedule" }],
            containers: [{
              name: "postgres", image: CANINE.postgresImage,
              env: [
                { name: "POSTGRES_PASSWORD", valueFrom: { secretKeyRef: { name: "canine-postgres", key: "password" } } },
                { name: "PGDATA", value: "/var/lib/postgresql/data/pgdata" },
              ],
              ports: [{ containerPort: 5432 }],
              readinessProbe: { exec: { command: ["pg_isready", "-U", "postgres"] }, periodSeconds: 5 },
              resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "512Mi" } },
              volumeMounts: [{ name: "data", mountPath: "/var/lib/postgresql/data" }],
            }],
            volumes: [{ name: "data", hostPath: { path: "/var/lib/stardust/canine-postgres" } }],
          },
        },
      },
    },
    { apiVersion: "v1", kind: "Service", metadata: meta("canine-postgres", dbNamespace), spec: { selector: { "app.kubernetes.io/name": "canine-postgres" }, ports: [{ port: 5432 }] } },
    deployment("canine", {
      ports: [{ containerPort: 3000 }],
      // Creates the database schema on its first start, which takes a while. TCP, because it rejects unknown host names.
      startupProbe: { tcpSocket: { port: 3000 }, periodSeconds: 5, failureThreshold: 60 },
      readinessProbe: { tcpSocket: { port: 3000 } },
      // It used about 800 MiB with one user and one project.
      resources: { requests: { cpu: "100m", memory: "768Mi" }, limits: { memory: "1536Mi" } },
    }),
    deployment("canine-worker", {
      command: ["bundle", "exec", "good_job", "start"],
      resources: { requests: { cpu: "100m", memory: "512Mi" }, limits: { memory: "1Gi" } },
    }),
    { apiVersion: "v1", kind: "Service", metadata: meta("canine"), spec: { selector: { "app.kubernetes.io/name": "canine" }, ports: [{ port: 3000 }] } },
  ];
}

/** Traefik on fixed node ports, for the load balancer of a pool to reach it without a cloud controller. */
export function ingressManifests(): Obj[] {
  const ns = CANINE.ingressNamespace;
  const name = "traefik";
  const meta = (namespaced = true) => ({ name, ...(namespaced ? { namespace: ns } : {}), labels: labels(name) });
  const roleName = { name: "stardust-traefik", labels: labels(name) };
  return [
    namespace(ns, "restricted"),
    { apiVersion: "v1", kind: "ServiceAccount", metadata: meta() },
    {
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: roleName,
      rules: [
        { apiGroups: [""], resources: ["services", "secrets", "nodes"], verbs: ["get", "list", "watch"] },
        { apiGroups: ["discovery.k8s.io"], resources: ["endpointslices"], verbs: ["get", "list", "watch"] },
        { apiGroups: ["networking.k8s.io"], resources: ["ingresses", "ingressclasses"], verbs: ["get", "list", "watch"] },
        { apiGroups: ["networking.k8s.io"], resources: ["ingresses/status"], verbs: ["update"] },
      ],
    },
    {
      apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRoleBinding", metadata: roleName,
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "stardust-traefik" }, subjects: [{ kind: "ServiceAccount", name, namespace: ns }],
    },
    { apiVersion: "networking.k8s.io/v1", kind: "IngressClass", metadata: meta(false), spec: { controller: "traefik.io/ingress-controller" } },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata: meta(),
      spec: {
        replicas: 2,
        selector: { matchLabels: { "app.kubernetes.io/name": name } },
        template: {
          metadata: { labels: labels(name) },
          spec: {
            serviceAccountName: name,
            // Counting the pods of the version being replaced would put the new ones together on the other node.
            topologySpreadConstraints: [{ maxSkew: 1, topologyKey: "kubernetes.io/hostname", whenUnsatisfiable: "ScheduleAnyway", labelSelector: { matchLabels: { "app.kubernetes.io/name": name } }, matchLabelKeys: ["pod-template-hash"] }],
            // Longer than Traefik takes: what it keeps accepting connections, plus 10 s for the last requests.
            terminationGracePeriodSeconds: 30,
            securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name, image: CANINE.traefikImage,
              args: [
                "--providers.kubernetesingress=true", "--providers.kubernetesingress.ingressclass=traefik",
                "--entrypoints.web.address=:8000", "--entrypoints.web.allowacmebypass=true",
                "--entrypoints.web.http.redirections.entrypoint.to=:443", "--entrypoints.web.http.redirections.entrypoint.scheme=https",
                "--entrypoints.websecure.address=:8443", "--entrypoints.websecure.http.tls=true",
                // While stopping, the nodes keep sending it connections until they learn of it.
                ...["web", "websecure"].map((e) => `--entrypoints.${e}.transport.lifecycle.requestacceptgracetimeout=10s`),
                "--entrypoints.ping.address=:8082", "--ping=true", "--ping.entrypoint=ping",
                "--global.checknewversion=false", "--global.sendanonymoususage=false",
              ],
              ports: [{ name: "web", containerPort: 8000 }, { name: "websecure", containerPort: 8443 }],
              readinessProbe: { httpGet: { path: "/ping", port: 8082 }, periodSeconds: 5 },
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "256Mi" } },
            }],
          },
        },
      },
    },
    { apiVersion: "policy/v1", kind: "PodDisruptionBudget", metadata: meta(), spec: { minAvailable: 1, selector: { matchLabels: { "app.kubernetes.io/name": name } } } },
    {
      apiVersion: "v1", kind: "Service", metadata: meta(),
      spec: {
        type: "NodePort", selector: { "app.kubernetes.io/name": name },
        ports: [{ name: "web", port: 80, targetPort: "web", nodePort: CANINE.httpPort }, { name: "websecure", port: 443, targetPort: "websecure", nodePort: CANINE.httpsPort }],
      },
    },
  ];
}

/** The name and the class are the ones Canine writes in the ingresses of its applications. */
export const issuerManifest = (email?: string): Obj => ({
  apiVersion: "cert-manager.io/v1", kind: "ClusterIssuer", metadata: { name: "letsencrypt" },
  spec: {
    acme: {
      ...(email ? { email } : {}), server: "https://acme-v02.api.letsencrypt.org/directory", privateKeySecretRef: { name: "letsencrypt-secret" },
      solvers: [{ http01: { ingress: { ingressClassName: "traefik" } } }],
    },
  },
});

/** Reasons applications would not be reachable from the internet. */
export function canineWarnings(spec: Spec): string[] {
  const sends = (listen: number, target: number) => spec.pools.some((p) => p.loadBalancer?.ports.some((x) => x.listen === listen && x.target === target));
  return [
    ...(sends(443, CANINE.httpsPort) ? [] : [`No pool load balancer sends 443 to ${CANINE.httpsPort}: applications will not be reachable over HTTPS.`]),
    ...(sends(80, CANINE.httpPort) ? [] : [`No pool load balancer sends 80 to ${CANINE.httpPort}: certificates cannot be issued.`]),
  ];
}

export interface InstallOptions {
  backup?: BackupConfig;
  run?: Kubectl;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export function checkEmail(email: string | undefined): void {
  if (email !== undefined && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new SpecError("--email must be an e-mail address; Let's Encrypt registers certificates with it.");
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Traefik, cert-manager and the Let's Encrypt issuer: what publishing a domain over HTTPS needs. */
export async function installIngress(run: Kubectl, email: string | undefined, sleep: (ms: number) => Promise<void> = wait): Promise<void> {
  const apply = (items: Obj[]) => run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
  const ready = (ns: string, name: string) => run(["rollout", "status", `deployment/${name}`, "-n", ns, "--timeout=7m"]);
  await apply(ingressManifests());
  await run(["apply", "-f", CANINE.certManager]);
  await ready(CANINE.ingressNamespace, "traefik");
  await ready("cert-manager", "cert-manager-webhook");
  // The webhook takes a moment more to trust its own certificate.
  for (let attempt = 1; ; attempt++) {
    try {
      await apply([issuerManifest(email)]);
      break;
    } catch (err) {
      if (attempt === 12) throw err;
      await sleep(5_000);
    }
  }
}

export async function installCanine(spec: Spec, dir: string, email: string | undefined, opts: InstallOptions = {}): Promise<string> {
  // Before touching anything.
  checkEmail(email);
  const run = opts.run ?? ((args, stdin) => clusterKubectl(dir, args, stdin));
  const log = opts.log ?? (() => {});
  const apply = (items: Obj[]) => run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
  const ready = (ns: string, name: string) => run(["rollout", "status", `deployment/${name}`, "-n", ns, "--timeout=7m"]);

  const secrets = await loadSecrets(run);
  log("Installing the ingress controller and cert-manager");
  await installIngress(run, email, opts.sleep);
  log("Installing Canine");
  const items = canineManifests(spec, secrets);
  const isWorker = (i: Obj) => i.kind === "Deployment" && (i.metadata as { name: string }).name === "canine-worker";
  await apply(items.filter((i) => !isWorker(i)));
  await ready(CANINE.dbNamespace, "canine-postgres");
  await ready(CANINE.namespace, "canine");
  // Canine creates the database schema on its first start; the worker fails without it.
  await apply(items.filter(isWorker));
  await ready(CANINE.namespace, "canine-worker");
  await apply(budgetManifests(CANINE.namespace));
  if (opts.backup) await apply(backupManifests(opts.backup, spec.name));
  // An earlier install may have set them up.
  const backedUp = opts.backup || (await run(["get", "cronjob", BACKUP.name, "-n", CANINE.dbNamespace, "--ignore-not-found", "-o", "name"])).trim();
  return [
    "Canine is running. Open it with:",
    `  kubectl -n ${CANINE.namespace} port-forward svc/canine 3000:3000`,
    "and go to http://localhost:3000 to create the administrator account.",
    backedUp ? "Its database is backed up every day." : "Warning: its database is not backed up; see docs/canine.md.",
    ...canineWarnings(spec).map((w) => `Warning: ${w}`),
  ].join("\n");
}
