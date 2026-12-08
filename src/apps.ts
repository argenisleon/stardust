import { checkEmail, ingressWarnings, installIngress, type Kubectl } from "./ingress.js";
import { FOLLOW } from "./deployer.js";
import * as engine from "./engine.js";
import { authFromDockerConfig, dockerConfig, parseImage, pinned, REGISTRY_ENV, resolveDigest, type Fetch, type RegistryAuth } from "./registry.js";
import path from "node:path";
import { decryptSecrets, fileDigest, readSecretsFile, secretsPassword } from "./secrets.js";
import { describeSource, infisicalVars } from "./infisical.js";
import { redisEnv, secretOf } from "./redis.js";
import { SpecError, type App, type Spec } from "./spec.js";

/** Where the databases of the cluster keep how to reach them (postgres.ts, mysql.ts). */
const DATABASES = "databases";

/**
 * The applications of a spec as plain Kubernetes objects, the same on every
 * provider. GitHub Actions builds each image; the deployer in the cluster
 * deploys the new ones (see deployer.ts).
 */

type Obj = Record<string, unknown>;

export const APPS = {
  ...FOLLOW,
  deployer: "stardust-deployer",
  registrySecret: "stardust-registry",
  // The agent image also carries the deployer.
  image: process.env.STARDUST_AGENT_IMAGE ?? "ghcr.io/argenisleon/stardust-agent:0.1.18",
  /** How long a replica with a port keeps serving after it is told to stop, while the nodes stop sending it requests. */
  drainSeconds: 10,
  /** On the pods of an app whose variables stardust keeps: changes when they change. */
  envAnnotation: "stardust.dev/env",
  ...REGISTRY_ENV,
};

const managed = { "app.kubernetes.io/managed-by": "stardust" };

/** Fixed replicas of an application, or undefined when it scales on its own. */
export const fixedReplicas = (app: App) => (app.autoscale ? undefined : app.replicas ?? 2);
/** The fewest replicas it can have. */
export const minReplicas = (app: App) => app.autoscale?.min ?? app.replicas ?? 2;

/**
 * An app without a port and with one fixed replica, such as a task scheduler:
 * its old replica stops before the new one starts, so two never run at once.
 */
export const runsAlone = (app: App) => app.port === undefined && fixedReplicas(app) === 1;

/**
 * What tells telemetry's vmagent to read an app's own metrics (telemetry.ts),
 * as Prometheus annotations; `false` keeps a port named metrics unread.
 */
function metricsAnnotations(app: App): Record<string, string> {
  const m = app.metrics;
  if (!m) return {};
  if (!m.enabled) return { "prometheus.io/scrape": "false" };
  return { "prometheus.io/scrape": "true", "prometheus.io/port": String(m.port ?? app.port), "prometheus.io/path": m.path };
}

/** The container's ports: the app's, and the one of its metrics when it is another. */
function containerPorts(app: App): Obj[] {
  const ports: Obj[] = app.port !== undefined ? [{ containerPort: app.port }] : [];
  const m = app.metrics;
  // vmagent only reads a port the container declares.
  if (m?.enabled && m.port !== undefined && m.port !== app.port) ports.push({ name: "metrics", containerPort: m.port });
  return ports;
}

function podAnnotations(app: App, envDigest?: string): { annotations?: Record<string, string> } {
  const annotations = { ...(envDigest ? { [APPS.envAnnotation]: envDigest } : {}), ...metricsAnnotations(app) };
  return Object.keys(annotations).length ? { annotations } : {};
}

/** `image` is what its pods run first: the one the app follows, pinned to a digest. */
export function appManifests(app: App, image: string, opts: { pullSecret?: boolean; envDigest?: string } = {}): Obj[] {
  const selector = { [APPS.label]: app.name };
  const labels = { "app.kubernetes.io/name": app.name, ...managed, ...selector };
  const metadata = { name: app.name, namespace: APPS.namespace, labels };
  const { port } = app;
  const env = { ...(port !== undefined ? { PORT: String(port) } : {}), ...app.env };
  const drain = port !== undefined ? APPS.drainSeconds : 0;

  const items: Obj[] = [
    {
      apiVersion: "apps/v1", kind: "Deployment",
      metadata: { ...metadata, annotations: { [APPS.annotation]: app.image } },
      // Without `replicas`: applying it again would undo what the HPA decided. See deployApps.
      spec: {
        // A new version never leaves fewer replicas serving than before.
        strategy: runsAlone(app) ? { type: "Recreate" } : { type: "RollingUpdate", rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } },
        selector: { matchLabels: selector },
        template: {
          // A change of its secret variables replaces the replicas, as a new image does.
          metadata: { labels, ...podAnnotations(app, opts.envDigest) },
          spec: {
            automountServiceAccountToken: false,
            ...(opts.pullSecret ? { imagePullSecrets: [{ name: APPS.registrySecret }] } : {}),
            // Counting the pods of the version being replaced would put the new ones together on the other node.
            topologySpreadConstraints: [{ maxSkew: 1, topologyKey: "kubernetes.io/hostname", whenUnsatisfiable: "ScheduleAnyway", labelSelector: { matchLabels: selector }, matchLabelKeys: ["pod-template-hash"] }],
            terminationGracePeriodSeconds: drain + app.stopSeconds,
            containers: [{
              name: APPS.container, image,
              ...(app.command ? { args: app.command } : {}),
              ...(containerPorts(app).length ? { ports: containerPorts(app) } : {}),
              env: Object.entries(env).map(([name, value]) => ({ name, value })),
              // For passwords, which do not belong in the spec. Created by hand; it may not exist.
              envFrom: [{ secretRef: { name: `${app.name}-env`, optional: true } }],
              ...(port !== undefined ? {
                readinessProbe: { ...(app.healthcheck ? { httpGet: { path: app.healthcheck, port } } : { tcpSocket: { port } }), periodSeconds: 5 },
                // Kubernetes waits before sending SIGTERM, so the image needs no `sleep` of its own.
                lifecycle: { preStop: { sleep: { seconds: drain } } },
              } : {}),
              // No CPU limit: it would slow the app down while the node has CPU to spare.
              resources: { requests: { cpu: app.cpu, memory: app.memory }, limits: { memory: app.memory } },
              securityContext: { allowPrivilegeEscalation: false },
            }],
          },
        },
      },
    },
  ];
  if (port !== undefined) items.push({ apiVersion: "v1", kind: "Service", metadata, spec: { selector, ports: [{ port: 80, targetPort: port }] } });
  if (app.domain) {
    items.push({
      apiVersion: "networking.k8s.io/v1", kind: "Ingress",
      metadata: { ...metadata, annotations: { "cert-manager.io/cluster-issuer": "letsencrypt" } },
      spec: {
        ingressClassName: "traefik",
        tls: [{ hosts: [app.domain], secretName: `${app.name}-tls` }],
        rules: [{ host: app.domain, http: { paths: [{ path: "/", pathType: "Prefix", backend: { service: { name: app.name, port: { number: 80 } } } }] } }],
      },
    });
  }
  if (app.autoscale) {
    items.push({
      apiVersion: "autoscaling/v2", kind: "HorizontalPodAutoscaler", metadata,
      spec: {
        scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: app.name },
        minReplicas: app.autoscale.min, maxReplicas: app.autoscale.max,
        metrics: [{ type: "Resource", resource: { name: "cpu", target: { type: "Utilization", averageUtilization: app.autoscale.cpuPercent } } }],
      },
    });
  }
  // With one replica a budget would keep its node from draining.
  if (minReplicas(app) >= 2) {
    items.push({
      apiVersion: "policy/v1", kind: "PodDisruptionBudget", metadata,
      // Pods that are not working do not keep their node from draining.
      spec: { maxUnavailable: 1, unhealthyPodEvictionPolicy: "AlwaysAllow", selector: { matchLabels: selector } },
    });
  }
  return items;
}

/** The namespace of the applications and the deployer that follows their images. */
export function deployerManifests(): Obj[] {
  const { namespace, deployer: name } = APPS;
  const labels = { "app.kubernetes.io/name": name, ...managed };
  const metadata = { name, namespace, labels };
  return [
    // Not "restricted": images that run as root are common.
    { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels: { "pod-security.kubernetes.io/enforce": "baseline" } } },
    { apiVersion: "v1", kind: "ServiceAccount", metadata },
    // Only the deployments of this namespace, and only to change them: it cannot read secrets.
    { apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata, rules: [{ apiGroups: ["apps"], resources: ["deployments"], verbs: ["get", "list", "patch"] }] },
    { apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata, roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name }, subjects: [{ kind: "ServiceAccount", name, namespace }] },
    {
      apiVersion: "apps/v1", kind: "Deployment", metadata,
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        selector: { matchLabels: { "app.kubernetes.io/name": name } },
        template: {
          metadata: { labels },
          spec: {
            serviceAccountName: name,
            securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: "deployer", image: APPS.image,
              command: ["tini", "--", "bun", "src/deployer-main.ts"],
              env: [
                { name: "STARDUST_NAMESPACE", value: namespace },
                { name: "NODE_EXTRA_CA_CERTS", value: "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt" },
              ],
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "128Mi" } },
              volumeMounts: [{ name: "registry", mountPath: "/etc/stardust/registry", readOnly: true }],
            }],
            // Missing while every image is public.
            volumes: [{ name: "registry", secret: { secretName: APPS.registrySecret, optional: true } }],
          },
        },
      },
    },
  ];
}

export const registrySecret = (auth: RegistryAuth): Obj => ({
  apiVersion: "v1", kind: "Secret", type: "kubernetes.io/dockerconfigjson",
  metadata: { name: APPS.registrySecret, namespace: APPS.namespace, labels: managed },
  stringData: { ".dockerconfigjson": dockerConfig(APPS.registry, auth) },
});

/** The registry user and token given in the environment, if any. */
export function registryAuthFromEnv(env: Record<string, string | undefined> = process.env): RegistryAuth | undefined {
  const username = env[APPS.userEnv];
  const password = env[APPS.tokenEnv];
  if (!username && !password) return undefined;
  if (!username || !password) throw new SpecError(`Set both ${APPS.userEnv} and ${APPS.tokenEnv} (save the missing one with credentials), or neither when every image is public: remove ${username ? APPS.userEnv : APPS.tokenEnv} from the environment or with credentials-unset. Nothing was changed.`);
  return { username, password };
}

/** The registry credentials for apply: only a spec with apps uses them, so an unrelated half-set token cannot stop it. */
export function registryAuthFor(spec: { apps?: unknown[] } | undefined, env: Record<string, string | undefined> = process.env): RegistryAuth | undefined {
  return spec?.apps?.length ? registryAuthFromEnv(env) : undefined;
}

/** The one a previous run left in the cluster, so the token is only needed once. */
async function storedAuth(run: Kubectl): Promise<RegistryAuth | undefined> {
  const raw = await run(["get", "secret", APPS.registrySecret, "-n", APPS.namespace, "--ignore-not-found", "-o", "json"]);
  const config = raw.trim() ? (JSON.parse(raw) as { data?: Record<string, string> }).data?.[".dockerconfigjson"] : undefined;
  return config ? authFromDockerConfig(Buffer.from(config, "base64").toString("utf8"), APPS.registry) : undefined;
}

const KINDS = ["Deployment", "Service", "Ingress", "HorizontalPodAutoscaler", "PodDisruptionBudget"];
const key = (item: { kind: string; metadata: { name: string } }) => `${item.kind.toLowerCase()}/${item.metadata.name}`;

/** Objects of applications in the cluster that the spec no longer has, as `kind/name`. */
export async function staleObjects(spec: Spec, run: Kubectl): Promise<string[]> {
  const raw = await run(["get", KINDS.join(",").toLowerCase(), "-n", APPS.namespace, "-l", APPS.label, "-o", "json"]);
  const existing = ((JSON.parse(raw) as { items?: { kind: string; metadata: { name: string } }[] }).items ?? []).map(key);
  // Which objects an application has does not depend on its image.
  const wanted = new Set((spec.apps ?? []).flatMap((app) => (appManifests(app, app.image) as { kind: string; metadata: { name: string } }[]).map(key)));
  return existing.filter((k) => !wanted.has(k)).sort();
}

/** With the certificate of each ingress, which cert-manager keeps after the ingress is gone. */
const withCertificates = (stale: string[]) => [
  ...stale,
  ...stale.filter((k) => k.startsWith("ingress/")).map((k) => `secret/${k.slice("ingress/".length)}-tls`),
];

/**
 * Whether `apply` deploys the apps after the machines: when the spec has an
 * `apps` section (`apps: []` deletes them all), or the cluster had apps before.
 */
export const appsToApply = (applied: Spec | undefined, previous: Spec | undefined): applied is Spec =>
  applied !== undefined && (applied.apps !== undefined || (previous?.apps?.length ?? 0) > 0);

/**
 * `apply`: the machines of a reviewed plan, then the apps of the spec in that
 * plan. When only the apps fail, the machines stay changed and it says so.
 */
export async function applyWithApps(dir: string, planId: string, opts: DeployOptions = {}): Promise<{ text: string; appsFailed: boolean }> {
  checkEmail(opts.email);
  const previous = await engine.loadApplied(dir);
  const parts = [await engine.apply(dir, planId)];
  const applied = await engine.loadApplied(dir);
  const run: Kubectl = (args, stdin) => engine.kubectl(dir, args, stdin);
  for (const step of afterMachines(dir, run, opts)) {
    if (!applied || !step.when(applied, previous)) continue;
    opts.log?.(step.log);
    try {
      parts.push(...(await step.run(applied)));
    } catch (err) {
      const message = (err as Error).message;
      parts.push(step.warning(step.whole ? message : message.split("\n")[0]!));
      return { text: parts.join("\n"), appsFailed: true };
    }
  }
  return { text: parts.join("\n"), appsFailed: false };
}

/** What apply does once the machines are there, in order; it stops at the first that fails. */
interface Step {
  when: (applied: Spec, previous: Spec | undefined) => boolean;
  log: string;
  run: (applied: Spec) => Promise<string[]>;
  warning: (reason: string) => string;
  /** The whole error, not only its first line: it may say what to change. */
  whole?: boolean;
}

const indented = (title: string, lines: string[]) => [title, ...lines.map((l) => `  ${l}`)];

function afterMachines(dir: string, run: Kubectl, opts: DeployOptions): Step[] {
  return [
    {
      // Before the disks: their driver calls Vultr from the nodes, which must be allowed first.
      when: (s) => s.provider === "vultr" && !!process.env.STARDUST_VULTR_SETUP_KEY?.trim(),
      log: "Allowing the nodes in Vultr's Access Control",
      run: async (s) => (await import("./vultr-setup.js")).allowNodes(s, (args) => run(args)),
      warning: (r) => `Warning: ${r}`,
    },
    {
      // The apps may need its disks and databases, so it goes first.
      when: (s) => !!s.platform,
      log: "Installing the platform",
      run: async (s) => indented("Platform:", await (await import("./platform.js")).applyPlatform(s, run, { dir, log: opts.log, baseDir: opts.baseDir })),
      warning: (r) => `Warning: the cluster was changed, but its platform was not installed, nor its apps: ${r}\nFix that and run the platform command with --yes, then apps --yes.`,
    },
    {
      // The copies of the main cluster's databases, before the apps that use them.
      when: (s) => !!s.standby,
      log: "Following the databases of the main cluster",
      run: async (s) => indented("Standby:", await (await import("./standby.js")).standbyStep(s, dir, run, opts)),
      warning: (r) => `Warning: the cluster was changed, but it does not follow the main cluster's databases, and its apps were not deployed: ${r}\nFix that and run apply again.`,
      whole: true,
    },
    {
      when: (s, previous) => appsToApply(s, previous),
      log: "Deploying the apps",
      run: async (s) => [await deployApps(s, run, opts)],
      warning: (r) => `Warning: the cluster was changed, but its apps were not deployed: ${r}\nFix that and run the apps command with --yes.`,
    },
    {
      // Once the apps answer here, the traffic may be sent to them.
      when: (s) => !!s.standby?.traffic,
      log: "Putting the traffic in front of both clusters",
      run: async (s) => indented("Visitors:", await (await import("./standby.js")).trafficStep(s, dir, { baseDir: opts.baseDir })),
      warning: (r) => `Warning: the cluster and its apps are ready, but visitors are not sent to it: ${r}\nFix that and run apply again.`,
    },
  ];
}

/** Reasons the applications would not work as the spec says. */
export function appWarnings(spec: Spec): string[] {
  const apps = spec.apps ?? [];
  return [
    ...(apps.some((a) => a.domain) ? ingressWarnings(spec) : []),
    ...apps.filter((a) => minReplicas(a) < 2 && !runsAlone(a)).map((a) => `App '${a.name}' can have a single replica: replacing its node interrupts it.`),
  ];
}

type Vars = { vars: Record<string, string>; version: string };

/** The variables from a secret of the namespace of the databases, read once per secret. */
async function fromCluster(cache: Map<string, Vars>, secret: string, run: Kubectl, missing: string, read: (raw: string) => Record<string, string>): Promise<Vars> {
  let cached = cache.get(secret);
  if (!cached) {
    const raw = await run(["get", "secret", secret, "-n", DATABASES, "--ignore-not-found", "-o", "json"]);
    if (!raw.trim()) throw new SpecError(missing);
    cached = { vars: read(raw), version: String((JSON.parse(raw) as { metadata?: { resourceVersion?: string } }).metadata?.resourceVersion ?? "") };
    cache.set(secret, cached);
  }
  return cached;
}

type Held = { vars: Record<string, string>; digest: string };
const nothing: Held = { vars: {}, digest: "" };

/** The variables of the app's project in Infisical, read once per project, environment and folder. */
async function vaultVars(app: App, cache: Map<string, Held>): Promise<Held> {
  if (!app.infisical) return nothing;
  const key = JSON.stringify(app.infisical);
  const held = cache.get(key) ?? (await infisicalVars(app.infisical));
  cache.set(key, held);
  return held;
}

/** The variables of the app's encrypted file, opened once per file. */
async function fileVars(app: App, cache: Map<string, Held>, opts: Pick<DeployOptions, "baseDir" | "secretsPassword">): Promise<Held> {
  if (!app.secrets) return nothing;
  if (!opts.baseDir) throw new SpecError(`App '${app.name}' has secrets, read from the folder of its spec: give plan the spec file (specFile), not its text, or use apps_plan and apps_apply.`);
  const file = path.resolve(opts.baseDir, app.secrets);
  let held = cache.get(file);
  if (!held) {
    const text = await readSecretsFile(file);
    if (text === undefined) throw new SpecError(`App '${app.name}' has secrets in ${app.secrets}, which does not exist. Create it with secrets-set.`);
    held = { vars: decryptSecrets(text, opts.secretsPassword ?? secretsPassword(), app.secrets), digest: fileDigest(text) };
    cache.set(file, held);
  }
  return held;
}

/** The secret variables of each app that has `secrets`, `infisical`, `database` or `redis`, with a digest that changes when they do. */
export async function appEnvs(apps: App[], run: Kubectl, opts: Pick<DeployOptions, "baseDir" | "secretsPassword"> = {}): Promise<Map<string, Held>> {
  const out = new Map<string, Held>();
  const files = new Map<string, Held>();
  const vaults = new Map<string, Held>();
  const secrets = new Map<string, Vars>();
  const none: Vars = { vars: {}, version: "" };
  for (const app of apps.filter((a) => a.secrets || a.infisical || a.database || a.redis)) {
    const fromVault = await vaultVars(app, vaults);
    const fromFile = await fileVars(app, files, opts);
    const fromDb = app.database
      ? await fromCluster(secrets, `${app.database}-app`, run, `App '${app.name}' uses database '${app.database}', which this cluster does not have. Create it with mysql-create or postgres-create.`, (raw) => databaseEnv(raw, DATABASES))
      : none;
    const fromRedis = app.redis
      ? await fromCluster(secrets, secretOf(app.redis), run, `App '${app.name}' uses Redis '${app.redis}', which this cluster does not have. Add it to platform.redis and run platform.`, redisEnv)
      : none;
    // What the cluster gives wins over a file that names another, and the file over Infisical.
    const digest = [fromVault.digest, fromFile.digest, fromDb.version && `-${app.database}.${fromDb.version}`, fromRedis.version && `-${app.redis}.r${fromRedis.version}`].join("");
    out.set(app.name, { vars: { ...fromVault.vars, ...fromFile.vars, ...fromDb.vars, ...fromRedis.vars }, digest });
  }
  return out;
}

/** Whether telemetry reads the app's own metrics, and where. */
const describeMetrics = (app: App): string => {
  if (!app.metrics) return "";
  return app.metrics.enabled ? `its metrics read at :${app.metrics.port ?? app.port}${app.metrics.path}` : "its metrics not read";
};

const describe = (app: App) => {
  const scale = app.autoscale ? `${app.autoscale.min} to ${app.autoscale.max} replicas` : `${fixedReplicas(app)} replica(s)`;
  const where = app.domain ? `at https://${app.domain}` : app.port === undefined ? "in the background" : "not published";
  const extra = [app.infisical ? `variables from ${describeSource(app.infisical)}` : "", app.secrets ? `secrets from ${app.secrets}` : "", app.database ? `database ${app.database}` : "", app.redis ? `Redis ${app.redis}` : "", describeMetrics(app)].filter(Boolean).join(", ");
  return `${app.name}: ${app.image}, ${scale} of ${app.cpu} CPU and ${app.memory}, ${where}${extra ? `; ${extra}` : ""}`;
};

/** The image each running app was deployed from (the tag its spec named), by app. Empty when the cluster does not say. */
async function deployedImages(run: Kubectl): Promise<Map<string, string>> {
  const raw = await run(["get", "deployments", "-n", APPS.namespace, "--ignore-not-found", "-o", "json"]).catch(() => "");
  if (!raw.trim()) return new Map();
  const items = (JSON.parse(raw) as { items?: { metadata: { name: string; annotations?: Record<string, string> } }[] }).items ?? [];
  return new Map(items.flatMap((i) => (i.metadata.annotations?.[FOLLOW.annotation] ? [[i.metadata.name, i.metadata.annotations[FOLLOW.annotation]!] as const] : [])));
}

/** For who reviews a plan: promoting a version is this line. */
const imageChange = (app: App, running: Map<string, string>) => {
  const now = running.get(app.name);
  return now && now !== app.image ? `\n    image changes: it runs ${now}` : "";
};

/** What `deployApps` would do. Reads the cluster and changes nothing. */
export async function previewApps(spec: Spec, run: Kubectl, opts: Pick<DeployOptions, "baseDir" | "secretsPassword"> = {}): Promise<string> {
  const apps = spec.apps ?? [];
  const stale = await staleObjects(spec, run);
  if (!apps.length && !stale.length) return "The spec has no apps and the cluster has none: nothing to do.";
  // Names only: the values are never printed.
  let secrets: string[] = [];
  if (apps.some((a) => a.secrets || a.infisical || a.database || a.redis)) {
    try {
      secrets = [...(await appEnvs(apps, run, opts))].map(([name, { vars }]) => `Would give ${name} ${Object.keys(vars).length} secret variable(s): ${Object.keys(vars).sort().join(", ")}.`);
    } catch (err) {
      secrets = [`warning: the secret variables could not be read, so --yes would stop: ${(err as Error).message.split("\n")[0]}`];
    }
  }
  const running = apps.length ? await deployedImages(run) : new Map<string, string>();
  return [
    ...(apps.length ? [`Would deploy in cluster '${spec.name}', namespace ${APPS.namespace}:`, ...apps.map((a) => `  ${describe(a)}${imageChange(a, running)}`)] : [`Cluster '${spec.name}' would have no apps.`]),
    ...secrets,
    ...(apps.some((a) => a.domain) ? ["Would install or update Traefik and cert-manager."] : []),
    ...(stale.length ? [`Would DELETE, because the spec no longer has them: ${withCertificates(stale).join(", ")}.`] : []),
    ...appWarnings(spec).map((w) => `warning: ${w}`),
    "Run it again with --yes to do it.",
  ].join("\n");
}

export interface DeployOptions {
  email?: string;
  /** Replaces the token kept in the cluster. */
  auth?: RegistryAuth;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  fetch?: Fetch;
  /** Folder of the spec, where the paths of `secrets` start. */
  baseDir?: string;
  /** Opens the files of `secrets`; STARDUST_SECRETS_PASSWORD by default. */
  secretsPassword?: string;
}

/** Makes the applications of the cluster the ones in the spec. */
export async function deployApps(spec: Spec, run: Kubectl, opts: DeployOptions = {}): Promise<string> {
  const apps = spec.apps ?? [];
  const log = opts.log ?? (() => {});
  const apply = (items: Obj[]) => run(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
  const ready = (name: string) => run(["rollout", "status", `deployment/${name}`, "-n", APPS.namespace, "--timeout=5m"]);

  // Before touching anything: every image must exist and be readable.
  checkEmail(opts.email);
  const auth = opts.auth ?? (await storedAuth(run));
  const images = new Map<string, string>();
  for (const app of apps) images.set(app.name, pinned(parseImage(app.image), await resolveDigest(app.image, auth, opts.fetch)));
  // And every secret variable must be readable.
  const envs = await appEnvs(apps, run, opts);

  if (apps.some((a) => a.domain)) {
    log("Installing the ingress controller and cert-manager");
    await installIngress(run, opts.email, opts.sleep);
  }
  log("Installing the deployer");
  await apply([...deployerManifests(), ...(opts.auth ? [registrySecret(opts.auth)] : [])]);
  if (envs.size) {
    log(`Saving the secret variables of ${[...envs.keys()].join(", ")}`);
    await saveEnvSecrets(envs, run);
  }
  if (apps.length) {
    log(`Deploying ${apps.map((a) => a.name).join(", ")}`);
    await apply(apps.flatMap((app) => appManifests(app, images.get(app.name)!, { pullSecret: !!auth, envDigest: envs.get(app.name)?.digest })));
  }
  const stale = await staleObjects(spec, run);
  if (stale.length) {
    log(`Deleting ${withCertificates(stale).join(", ")}`);
    await run(["delete", ...withCertificates(stale), "-n", APPS.namespace, "--ignore-not-found"]);
  }
  // After deleting the HPA of an app that no longer scales on its own, which would undo it.
  for (const app of apps) {
    // While the cluster stands by its databases only read: queues and schedulers would fail.
    const replicas = spec.standby && app.port === undefined ? 0 : fixedReplicas(app);
    if (replicas !== undefined) await run(["scale", `deployment/${app.name}`, "-n", APPS.namespace, `--replicas=${replicas}`]);
  }
  for (const app of apps) await ready(app.name);
  let following = apps.length ? "New images are deployed within a minute of being pushed." : "";
  try {
    await ready(APPS.deployer);
  } catch (err) {
    following = `Warning: the deployer did not start, so new images will not be deployed: ${(err as Error).message.split("\n")[0]}`;
  }
  const stopped = spec.standby ? apps.filter((a) => a.port === undefined) : [];
  return [
    ...(apps.length ? ["Running:", ...apps.map((a) => `  ${describe(a)}`)] : ["No apps are running."]),
    ...(stopped.length ? [`Stopped while this cluster stands by, until failover: ${stopped.map((a) => a.name).join(", ")}.`] : []),
    following,
    ...appWarnings(spec).map((w) => `Warning: ${w}`),
  ].filter(Boolean).join("\n");
}

/** The GitHub Actions workflow that builds the image of an app and pushes it where the cluster looks. */
/**
 * Where the workflow of an app goes in its repository. One per branch that is built: with a branch for
 * each environment (develop for test, main for production), both files live side by side.
 */
export const workflowFile = (app: string, branch = "main"): string =>
  `.github/workflows/build-${app}${branch === "main" ? "" : `-${branch.replace(/[^A-Za-z0-9._-]+/g, "-")}`}.yml`;

export function workflowFor(app: App, branch = "main", context = ".", dockerfile?: string): string {
  const ref = parseImage(app.image);
  if (ref.digest) throw new SpecError(`App '${app.name}' is pinned to a digest; give it a tag for the workflow to push to.`);
  const dir = context.replace(/\\/g, "/").replace(/^\.\/|\/+$/g, "") || ".";
  if (dir.startsWith("/") || dir.split("/").includes("..")) throw new SpecError(`--context must be a folder inside the repository, such as apps/${app.name}.`);
  const file = dockerfile?.replace(/\\/g, "/").replace(/^\.\//, "");
  if (file !== undefined && (!file || file.startsWith("/") || file.split("/").includes(".."))) throw new SpecError("--dockerfile must be a file inside the repository, such as Dockerfile.production.");
  const repository = `${ref.registry}/${ref.repository}`;
  return `# Generated by stardust for app '${app.name}'. Save it in the repository of the app in
# .github/workflows/. The cluster deploys ${repository}:${ref.tag} when it changes.
name: Build and publish ${app.name}${branch === "main" ? "" : ` (${branch})`}
on:
  push:
    branches: [${JSON.stringify(branch)}]${dir === "." ? "" : `
    # Only when the app changes, in a repository that holds more than this app.
    paths: [${JSON.stringify(`${dir}/**`)}]`}
permissions:
  contents: read
  packages: write
concurrency:
  group: publish-${app.name}-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/login-action@v3
        with:
          registry: ${ref.registry}
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          context: ${dir}${file ? `
          file: ${file}` : ""}
          push: true
          # The second tag is never moved: put it in stardust.yaml to go back to this version.
          tags: |
            ${repository}:${ref.tag}
            ${repository}:\${{ github.sha }}
`;
}

/**
 * Variables in a .env file: KEY=value lines, with `#` comments, an optional
 * `export`, and values in quotes. Nothing is expanded.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  text.replace(/^\uFEFF/, "").split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) throw new SpecError(`Line ${i + 1} of the env file is not KEY=value.`);
    let value = m[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length > 1 && value.endsWith(quote)) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\(["\\])/g, "$1");
    } else value = value.replace(/\s+#.*$/, "");
    vars[m[1]!] = value;
  });
  return vars;
}

/**
 * How an app reaches a database of the cluster, from the secret `<name>-app`
 * of its namespace (MySQL or PostgreSQL): as DATABASE_URL and as the DB_
 * variables that frameworks such as Laravel read.
 */
export function databaseEnv(secret: string, namespace: string): Record<string, string> {
  const data = (JSON.parse(secret) as { data?: Record<string, string> }).data ?? {};
  const get = (key: string) => {
    if (!data[key]) throw new SpecError(`The secret of the database has no '${key}'.`);
    return Buffer.from(data[key]!, "base64").toString("utf8");
  };
  // From the namespace of the apps a short name does not reach it.
  const short = get("host");
  const host = short.includes(".") ? short : `${short}.${namespace}.svc.cluster.local`;
  return {
    DATABASE_URL: get("uri").replace(`@${short}:`, `@${host}:`).replace(`@${short}/`, `@${host}/`),
    DB_HOST: host, DB_PORT: get("port"), DB_DATABASE: get("dbname"), DB_USERNAME: get("username"), DB_PASSWORD: get("password"),
  };
}

/** Server-side: a client-side apply would keep a copy of every value in an annotation. */
async function saveEnvSecrets(envs: Map<string, { vars: Record<string, string> }>, run: Kubectl): Promise<void> {
  const items = [...envs].map(([name, { vars }]) => envSecret(name, vars));
  await run(["apply", "--server-side", "--force-conflicts", "--field-manager=stardust", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
}

export const envSecret = (app: string, vars: Record<string, string>): Obj => ({
  apiVersion: "v1", kind: "Secret", type: "Opaque",
  metadata: { name: `${app}-env`, namespace: APPS.namespace, labels: { ...managed, [APPS.label]: app } },
  data: Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, Buffer.from(v, "utf8").toString("base64")])),
});

/**
 * Replaces the secret `<app>-env` of each app with these variables and
 * restarts the apps that are running, so they read them.
 */
export async function setAppEnv(names: string[], vars: Record<string, string>, run: Kubectl): Promise<string> {
  // Before the first deployment of the apps, their namespace does not exist yet.
  await run(["apply", "-f", "-"], JSON.stringify(deployerManifests()[0]));
  await saveEnvSecrets(new Map(names.map((n) => [n, { vars }])), run);
  const restarted: string[] = [];
  for (const name of names) {
    if (!(await run(["get", "deployment", name, "-n", APPS.namespace, "--ignore-not-found", "-o", "name"])).trim()) continue;
    await run(["rollout", "restart", `deployment/${name}`, "-n", APPS.namespace]);
    restarted.push(name);
  }
  for (const name of restarted) await run(["rollout", "status", `deployment/${name}`, "-n", APPS.namespace, "--timeout=10m"]);
  return [
    `Saved ${Object.keys(vars).length} variable(s) for ${names.join(", ")}.`,
    restarted.length ? `Restarted ${restarted.join(", ")}.` : "No app was running yet; they read them when they start.",
  ].join("\n");
}
