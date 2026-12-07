import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "../src/compile.js";
import { parseSpec } from "../src/spec.js";
import { SCHEMATIC, vultrIsoArgs, vultrIsoUrl } from "../src/talos-image.js";

const factory = (iso: { status: number; location?: string }) => {
  const asked: string[] = [];
  const request = (async (url: string, init?: RequestInit) => {
    asked.push(`${init?.method} ${url} ${init?.redirect ?? ""}`.trim());
    if (url.endsWith("/schematics")) return new Response(JSON.stringify({ id: "abc123" }), { status: 201 });
    return new Response(null, { status: iso.status, headers: iso.location ? { location: iso.location } : {} });
  }) as typeof fetch;
  return { asked, request };
};

test("Vultr gets the address the factory redirects to, since it does not follow redirects", async () => {
  const signed = "https://assets.factory.talos.dev/assets/ba41?X-Amz-Expires=3600&X-Amz-Signature=s";
  const f = factory({ status: 302, location: signed });
  assert.equal(await vultrIsoUrl("v1.14.7", f.request), signed);
  assert.deepEqual(f.asked, ["POST https://factory.talos.dev/schematics", "GET https://factory.talos.dev/image/abc123/v1.14.7/vultr-amd64.iso manual"]);
  assert.deepEqual(await vultrIsoArgs("v1.14.7", f.request), ["-var", `vultr_iso_url=${signed}`]);
});

test("a factory that serves the image directly needs nothing, and one without it says so", async () => {
  assert.deepEqual(await vultrIsoArgs("v1.14.7", factory({ status: 200 }).request), []);
  await assert.rejects(vultrIsoUrl("v9.9.9", factory({ status: 404 }).request), /no Vultr image of Talos v9\.9\.9/);
  await assert.rejects(vultrIsoUrl("v1.14.7", (async () => { throw new Error("offline"); }) as unknown as typeof fetch), /Could not reach the Talos image factory.*offline/);
});

test("the image of Vultr keeps its address once created, and a new Talos version replaces it", () => {
  const tf = compile(parseSpec(`
name: shop
provider: vultr
region: ewr
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools: [{ name: web, count: 1 }]`)) as any;
  assert.deepEqual(tf.variable, { vultr_iso_url: { type: "string", default: "" } });
  const iso = tf.resource.vultr_iso_private.talos;
  assert.match(iso.url, /var\.vultr_iso_url != "" \? var\.vultr_iso_url : data\.talos_image_factory_urls\.vultr\.urls\.iso/);
  assert.deepEqual(iso.lifecycle, { ignore_changes: ["url"], replace_triggered_by: ["terraform_data.talos_iso"] });
  assert.equal(tf.resource.talos_image_factory_schematic.this.schematic, SCHEMATIC);
  const patch = JSON.parse(tf.resource.talos_machine_configuration_apply.cp_1.config_patches[0]);
  assert.equal(patch.machine.install.image, "${data.talos_image_factory_urls.vultr.urls.installer}", "the Talos installed to disk is the version of the ISO");
});

test("a Vultr load balancer reaches the nodes as a source of its own, and its quirks do not change every plan", () => {
  const tf = compile(parseSpec(`
name: shop
provider: vultr
region: ewr
adminCidrs: ["203.0.113.7/32"]
controlPlane: {}
pools:
  - { name: web, count: 2, loadBalancer: { ports: [{ listen: 443, target: 30443 }] } }`)) as any;
  const rule = tf.resource.vultr_firewall_rule.lb_web_30443_lb_web;
  assert.equal(rule.source, "${vultr_load_balancer.lb_web.id}", "not its public address, which is not where it calls from");
  assert.deepEqual([rule.subnet, rule.subnet_size], ["0.0.0.0", 0]);
  assert.deepEqual(rule.lifecycle, { ignore_changes: ["source"], replace_triggered_by: ["vultr_load_balancer.lb_web.id"] });
  assert.deepEqual(tf.resource.vultr_load_balancer.lb_web.lifecycle, { ignore_changes: ["health_check[0].path"] });
  const admin = Object.values(tf.resource.vultr_firewall_rule).find((r: any) => r.notes === "Kubernetes API" && r.subnet === "203.0.113.7") as any;
  assert.equal(admin.source, undefined, "other rules keep their addresses");
});
