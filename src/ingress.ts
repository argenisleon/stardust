import { SpecError, type Spec } from "./spec.js";

/**
 * What publishing applications over HTTPS needs: Traefik on fixed node ports,
 * which the load balancer of a pool reaches without a cloud controller, and
 * cert-manager with a Let's Encrypt issuer.
 */

type Obj = Record<string, unknown>;
export type Kubectl = (args: string[], stdin?: string) => Promise<string>;

export const INGRESS = {
  namespace: "stardust-ingress",
  traefikImage: "docker.io/library/traefik:v3.8.0@sha256:00c9734983e74ae35a1fc18eaee9e9da13f3dde95c4e45b3b8c3b60e0dbd2d17",
  certManager: "https://github.com/cert-manager/cert-manager/releases/download/v1.21.3/cert-manager.yaml",
  /** Node ports a pool load balancer must send 80 and 443 to. */
  httpPort: 30080,
  httpsPort: 30443,
};

const labels = (name: string) => ({ "app.kubernetes.io/name": name, "app.kubernetes.io/managed-by": "stardust" });
const namespace = (name: string, level: "baseline" | "privileged" | "restricted"): Obj => ({
  apiVersion: "v1", kind: "Namespace", metadata: { name, labels: { "pod-security.kubernetes.io/enforce": level } },
});

/** Traefik on fixed node ports, for the load balancer of a pool to reach it without a cloud controller. */
export function ingressManifests(): Obj[] {
  const ns = INGRESS.namespace;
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
              name, image: INGRESS.traefikImage,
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
        ports: [{ name: "web", port: 80, targetPort: "web", nodePort: INGRESS.httpPort }, { name: "websecure", port: 443, targetPort: "websecure", nodePort: INGRESS.httpsPort }],
      },
    },
  ];
}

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
export function ingressWarnings(spec: Spec): string[] {
  const sends = (listen: number, target: number) => spec.pools.some((p) => p.loadBalancer?.ports.some((x) => x.listen === listen && x.target === target));
  return [
    ...(sends(443, INGRESS.httpsPort) ? [] : [`No pool load balancer sends 443 to ${INGRESS.httpsPort}: applications will not be reachable over HTTPS.`]),
    ...(sends(80, INGRESS.httpPort) ? [] : [`No pool load balancer sends 80 to ${INGRESS.httpPort}: certificates cannot be issued.`]),
  ];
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
  await run(["apply", "-f", INGRESS.certManager]);
  await ready(INGRESS.namespace, "traefik");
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
