import assert from "node:assert/strict";
import { test } from "node:test";
import { ingressManifests, ingressWarnings, installIngress, issuerManifest } from "../src/ingress.js";
import { parseSpec } from "../src/spec.js";

const spec = (ports = "[{ listen: 80, target: 30080 }, { listen: 443, target: 30443 }]") =>
  parseSpec(`
name: demo
provider: hetzner
region: nbg1
adminCidrs: ["203.0.113.7/32"]
controlPlane: { count: 3 }
pools:
  - { name: web, count: 2, loadBalancer: { ports: ${ports} } }`);
const find = (items: any[], kind: string, name: string) => items.find((i) => i.kind === kind && i.metadata.name === name);

test("Traefik listens on fixed node ports and asks the cloud for nothing", () => {
  const items = ingressManifests() as any[];
  assert.ok(!items.some((i) => i.kind === "PersistentVolumeClaim" || i.spec?.type === "LoadBalancer"));
  assert.deepEqual(find(items, "Service", "traefik").spec.ports.map((p: any) => [p.port, p.nodePort]), [[80, 30080], [443, 30443]]);
});

test("Traefik keeps accepting connections while it stops, within the time it is given, and spreads its new pods", () => {
  const pod = find(ingressManifests() as any[], "Deployment", "traefik").spec.template.spec;
  const graces = pod.containers[0].args.flatMap((a: string) => a.match(/^--entrypoints\.(\w+)\.transport\.lifecycle\.requestacceptgracetimeout=(\d+)s$/)?.slice(1, 3) ?? []);
  assert.deepEqual(graces, ["web", "10", "websecure", "10"]);
  // Traefik then gives the last requests 10 s by default.
  assert.ok(pod.terminationGracePeriodSeconds > 10 + 10);
  assert.deepEqual(pod.topologySpreadConstraints[0].matchLabelKeys, ["pod-template-hash"]);
});

test("the issuer waits for cert-manager, and no address is sent unless one is given", async () => {
  const calls: string[] = [];
  let issuerFailures = 2;
  const run = async (args: string[], stdin?: string) => {
    if (stdin?.includes("ClusterIssuer") && issuerFailures-- > 0) throw new Error("webhook not ready");
    calls.push(args[0] === "apply" ? `apply ${stdin ? JSON.parse(stdin).items.at(-1).kind : "cert-manager"}` : `${args[0]} ${args[2] ?? ""}`);
    return "";
  };
  await installIngress(run, "ops@example.com", async () => {});
  assert.ok(calls.indexOf("apply ClusterIssuer") > calls.indexOf("rollout deployment/cert-manager-webhook"));
  assert.equal((issuerManifest("ops@example.com") as any).spec.acme.email, "ops@example.com");
  assert.ok(!("email" in (issuerManifest() as any).spec.acme));
});

test("warns when the load balancer does not lead to the ingress", () => {
  assert.deepEqual(ingressWarnings(spec()), []);
  assert.equal(ingressWarnings(spec("[{ listen: 443, target: 30443 }]")).length, 1);
  assert.match(ingressWarnings(spec("[{ listen: 443, target: 30443 }]"))[0]!, /certificates/);
});
