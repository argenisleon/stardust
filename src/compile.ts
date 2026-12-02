import { ADDONS, CATALOG, instanceFor } from "./catalog.js";
import { expandLbs, expandNodes, providerId, type Lb, type Node, type Provider, type Spec } from "./spec.js";

type Obj = Record<string, unknown>;

type Source =
  | { kind: "cidr"; cidr: string }
  | { kind: "any" }
  | { kind: "node"; node: Node }
  | { kind: "lb"; lb: Lb };

interface Rule {
  id: string;
  note: string;
  proto: "tcp" | "udp";
  port: number;
  sources: Source[];
}

const nodeIp: Record<Provider, (n: Node) => string> = {
  hetzner: (n) => `\${hcloud_server.${n.key}.ipv4_address}`,
  vultr: (n) => `\${vultr_instance.${n.key}.main_ip}`,
  digitalocean: (n) => `\${digitalocean_droplet.${n.key}.ipv4_address}`,
};

const lbIp: Record<Provider, (l: Lb) => string> = {
  hetzner: (l) => `\${hcloud_load_balancer.${l.key}.ipv4}`,
  vultr: (l) => `\${vultr_load_balancer.${l.key}.ipv4}`,
  digitalocean: (l) => `\${digitalocean_loadbalancer.${l.key}.ip}`,
};

const ipOf = (n: Node) => nodeIp[n.provider](n);
const isStatic = (s: Source) => s.kind === "cidr" || s.kind === "any";

/**
 * Compiles a spec into an OpenTofu configuration in JSON syntax.
 *
 * Every node gets a public IPv4 and is protected by the provider firewall.
 * Nodes talk to each other over their public IPs, encrypted with Talos
 * KubeSpan (WireGuard). A private network of the provider would avoid public
 * traffic; that is not implemented yet.
 *
 * `nodes` overrides the node list derived from the spec; a rollout uses it for
 * intermediate states where nodes of one group differ in size. `backend` is
 * the state backend block; without it the state stays on disk.
 */
export function compile(spec: Spec, nodes: Node[] = expandNodes(spec), backend?: Obj): Obj {
  const lbs = expandLbs(spec);
  const talosVersion = spec.talosVersion ?? CATALOG.talosVersion;
  const clusterTag = `stardust-${spec.name}`;
  const used = [...new Set(nodes.map((n) => n.provider))];

  const resource: Record<string, Record<string, Obj>> = {};
  const data: Record<string, Record<string, Obj>> = {};
  const res = (type: string, name: string, body: Obj) => ((resource[type] ??= {})[name] = body);
  const dat = (type: string, name: string, body: Obj) => ((data[type] ??= {})[name] = body);

  const apiLb = lbs.find((l) => l.kind === "api");
  const rules: Rule[] = [
    {
      id: "talos_api", note: "Talos API", proto: "tcp", port: 50000,
      sources: [...spec.adminCidrs.map((cidr) => ({ kind: "cidr", cidr }) as Source), ...nodes.map((node) => ({ kind: "node", node }) as Source)],
    },
    { id: "talos_trustd", note: "Talos trustd", proto: "tcp", port: 50001, sources: nodes.map((node) => ({ kind: "node", node })) },
    {
      id: "kube_api", note: "Kubernetes API", proto: "tcp", port: 6443,
      sources: [
        ...spec.adminCidrs.map((cidr) => ({ kind: "cidr", cidr }) as Source),
        ...nodes.map((node) => ({ kind: "node", node }) as Source),
        ...(apiLb ? [{ kind: "lb", lb: apiLb } as Source] : []),
      ],
    },
    { id: "kubespan", note: "KubeSpan WireGuard", proto: "udp", port: 51820, sources: [{ kind: "any" }] },
    ...lbs.filter((l) => l.kind === "pool").flatMap((lb) =>
      lb.ports.map((p): Rule => ({ id: `${lb.key}_${p.target}`, note: `Load balancer ${lb.name}`, proto: "tcp", port: p.target, sources: [{ kind: "lb", lb }] })),
    ),
  ];
  /** A load balancer only reaches nodes of its own provider. */
  const rulesFor = (provider: Provider) =>
    rules
      .map((r) => ({ ...r, sources: r.sources.filter((s) => s.kind !== "lb" || s.lb.provider === provider) }))
      .filter((r) => r.sources.length > 0);

  // ---- Talos image ---------------------------------------------------------
  if (used.includes("vultr") || used.includes("digitalocean")) {
    res("talos_image_factory_schematic", "this", { schematic: JSON.stringify({ customization: {} }) });
  }
  const factoryUrls = (name: string, platform: string) =>
    dat("talos_image_factory_urls", name, {
      talos_version: talosVersion,
      schematic_id: "${talos_image_factory_schematic.this.id}",
      platform,
      architecture: "amd64",
    });

  // ---- Hetzner -------------------------------------------------------------
  if (used.includes("hetzner")) {
    const mine = nodes.filter((n) => n.provider === "hetzner");
    const cidrs = (r: Rule, pick: (s: Source) => boolean) =>
      r.sources.filter(pick).flatMap((s) =>
        s.kind === "any" ? ["0.0.0.0/0", "::/0"] : s.kind === "cidr" ? [s.cidr] : s.kind === "node" ? [`${ipOf(s.node)}/32`] : [`${lbIp.hetzner(s.lb)}/32`],
      );
    const fwRules = (pick: (s: Source) => boolean) =>
      rulesFor("hetzner")
        .map((r) => ({ direction: "in", protocol: r.proto, port: String(r.port), source_ips: cidrs(r, pick), description: r.note }))
        .filter((r) => r.source_ips.length > 0);

    // Hetzner has no image import by URL: the Talos snapshot is uploaded once, out of band.
    dat("hcloud_image", "talos", {
      with_selector: spec.providers.hetzner?.imageSelector ?? "os=talos",
      with_architecture: "x86",
      most_recent: true,
    });
    // Attached at creation, so a booting node is never reachable without a firewall.
    res("hcloud_firewall", "base", { name: `${spec.name}-base`, rule: fwRules(isStatic) });
    // Depends on the node addresses, so it is applied by label once they exist.
    res("hcloud_firewall", "peers", {
      name: `${spec.name}-peers`,
      rule: fwRules((s) => !isStatic(s)),
      apply_to: [{ label_selector: `stardust-cluster=${spec.name}` }],
    });
    for (const n of mine) {
      res("hcloud_server", n.key, {
        name: n.name,
        server_type: instanceFor("hetzner", n.size).type,
        location: n.region,
        image: "${data.hcloud_image.talos.id}",
        firewall_ids: ["${hcloud_firewall.base.id}"],
        ignore_remote_firewall_ids: true,
        labels: { "stardust-cluster": spec.name, "stardust-role": n.role, "stardust-group": n.group },
      });
    }
    for (const lb of lbs.filter((l) => l.provider === "hetzner")) {
      res("hcloud_load_balancer", lb.key, {
        name: lb.name,
        load_balancer_type: CATALOG.providers.hetzner.loadBalancer.type,
        location: lb.region,
        labels: { "stardust-cluster": spec.name },
      });
      for (const p of lb.ports) {
        res("hcloud_load_balancer_service", `${lb.key}_${p.listen}`, {
          load_balancer_id: `\${hcloud_load_balancer.${lb.key}.id}`,
          protocol: "tcp", listen_port: p.listen, destination_port: p.target,
        });
      }
      for (const n of mine.filter((x) => x.group === lb.group)) {
        res("hcloud_load_balancer_target", `${lb.key}_${n.key}`, {
          type: "server",
          load_balancer_id: `\${hcloud_load_balancer.${lb.key}.id}`,
          server_id: `\${hcloud_server.${n.key}.id}`,
        });
      }
    }
  }

  // ---- Vultr ---------------------------------------------------------------
  if (used.includes("vultr")) {
    const mine = nodes.filter((n) => n.provider === "vultr");
    factoryUrls("vultr", "vultr");
    res("vultr_iso_private", "talos", { url: "${data.talos_image_factory_urls.vultr.urls.iso}" });
    // An empty Vultr firewall group denies all inbound traffic, so nodes are closed until rules land.
    res("vultr_firewall_group", "cluster", { description: clusterTag });
    for (const r of rulesFor("vultr")) {
      r.sources.forEach((s, i) => {
        const [subnet, size] =
          s.kind === "any" ? ["0.0.0.0", 0]
          : s.kind === "cidr" ? [s.cidr.split("/")[0], Number(s.cidr.split("/")[1])]
          : s.kind === "node" ? [ipOf(s.node), 32]
          : [lbIp.vultr(s.lb), 32];
        const suffix = s.kind === "node" ? s.node.key : s.kind === "lb" ? s.lb.key : s.kind === "any" ? "any" : `cidr_${i}`;
        res("vultr_firewall_rule", `${r.id}_${suffix}`, {
          firewall_group_id: "${vultr_firewall_group.cluster.id}",
          protocol: r.proto, ip_type: "v4", subnet, subnet_size: size, port: String(r.port), notes: r.note,
        });
      });
    }
    for (const n of mine) {
      res("vultr_instance", n.key, {
        plan: instanceFor("vultr", n.size).type,
        region: n.region,
        iso_id: "${vultr_iso_private.talos.id}",
        hostname: n.name,
        label: n.name,
        firewall_group_id: "${vultr_firewall_group.cluster.id}",
        tags: [clusterTag, n.role, n.group],
      });
    }
    for (const lb of lbs.filter((l) => l.provider === "vultr")) {
      res("vultr_load_balancer", lb.key, {
        region: lb.region,
        label: lb.name,
        forwarding_rules: lb.ports.map((p) => ({ frontend_protocol: "tcp", frontend_port: p.listen, backend_protocol: "tcp", backend_port: p.target })),
        health_check: [{ protocol: "tcp", port: lb.ports[0]!.target }],
        attached_instances: mine.filter((x) => x.group === lb.group).map((n) => `\${vultr_instance.${n.key}.id}`),
      });
    }
  }

  // ---- DigitalOcean --------------------------------------------------------
  if (used.includes("digitalocean")) {
    const mine = nodes.filter((n) => n.provider === "digitalocean");
    const inbound = (pick: (s: Source) => boolean) =>
      rulesFor("digitalocean").flatMap((r) => {
        const picked = r.sources.filter(pick);
        if (picked.length === 0) return [];
        const addresses = picked.flatMap((s) => (s.kind === "any" ? ["0.0.0.0/0", "::/0"] : s.kind === "cidr" ? [s.cidr] : s.kind === "node" ? [`${ipOf(s.node)}/32`] : []));
        const lbIds = picked.flatMap((s) => (s.kind === "lb" ? [`\${digitalocean_loadbalancer.${s.lb.key}.id}`] : []));
        return [{
          protocol: r.proto, port_range: String(r.port),
          ...(addresses.length ? { source_addresses: addresses } : {}),
          ...(lbIds.length ? { source_load_balancer_uids: lbIds } : {}),
        }];
      });
    const everywhere = ["0.0.0.0/0", "::/0"];

    factoryUrls("digitalocean", "digital-ocean");
    res("digitalocean_tag", "cluster", { name: clusterTag });
    res("digitalocean_custom_image", "talos", {
      name: `${spec.name}-talos-${talosVersion}`,
      url: "${data.talos_image_factory_urls.digitalocean.urls.disk_image}",
      regions: [...new Set(mine.map((n) => n.region))],
      distribution: "Unknown OS",
    });
    res("digitalocean_firewall", "base", {
      name: `${spec.name}-base`,
      tags: ["${digitalocean_tag.cluster.id}"],
      inbound_rule: inbound(isStatic),
      // DigitalOcean blocks outbound traffic unless a rule allows it.
      outbound_rule: [
        { protocol: "tcp", port_range: "1-65535", destination_addresses: everywhere },
        { protocol: "udp", port_range: "1-65535", destination_addresses: everywhere },
        { protocol: "icmp", destination_addresses: everywhere },
      ],
    });
    res("digitalocean_firewall", "peers", {
      name: `${spec.name}-peers`,
      tags: ["${digitalocean_tag.cluster.id}"],
      inbound_rule: inbound((s) => !isStatic(s)),
    });
    for (const n of mine) {
      res("digitalocean_droplet", n.key, {
        name: n.name,
        size: instanceFor("digitalocean", n.size).type,
        region: n.region,
        image: "${digitalocean_custom_image.talos.id}",
        tags: ["${digitalocean_tag.cluster.id}"],
        ssh_keys: spec.providers.digitalocean?.sshKeys ?? [],
        // The tag-based firewall must exist before the droplet boots.
        depends_on: ["digitalocean_firewall.base"],
      });
    }
    for (const lb of lbs.filter((l) => l.provider === "digitalocean")) {
      res("digitalocean_loadbalancer", lb.key, {
        name: lb.name,
        region: lb.region,
        forwarding_rule: lb.ports.map((p) => ({ entry_protocol: "tcp", entry_port: p.listen, target_protocol: "tcp", target_port: p.target })),
        healthcheck: [{ protocol: "tcp", port: lb.ports[0]!.target }],
        droplet_ids: mine.filter((x) => x.group === lb.group).map((n) => `\${digitalocean_droplet.${n.key}.id}`),
      });
    }
  }

  // ---- Talos and Kubernetes -----------------------------------------------
  const cps = nodes.filter((n) => n.role === "controlplane");
  const first = cps[0]!;
  const workers = nodes.filter((n) => n.role === "worker");
  const endpoint = apiLb ? lbIp[apiLb.provider](apiLb) : ipOf(first);
  const clientConfig = "${talos_machine_secrets.this.client_configuration}";
  const clusterPatch = {
    machine: {
      network: { kubespan: { enabled: true } },
      // Lets metrics-server reach kubelets over verified TLS.
      kubelet: { extraArgs: { "rotate-server-certificates": "true" } },
    },
    cluster: {
      discovery: { enabled: true },
      extraManifests: [ADDONS.kubeletServingCertApprover, ADDONS.metricsServer],
      ...(workers.length === 0 ? { allowSchedulingOnControlPlanes: true } : {}),
    },
  };

  res("talos_machine_secrets", "this", { talos_version: talosVersion });
  for (const type of ["controlplane", ...(workers.length ? ["worker"] : [])]) {
    dat("talos_machine_configuration", type, {
      cluster_name: spec.name,
      cluster_endpoint: `https://${endpoint}:6443`,
      machine_type: type,
      machine_secrets: "${talos_machine_secrets.this.machine_secrets}",
      talos_version: talosVersion,
      ...(spec.kubernetesVersion ? { kubernetes_version: spec.kubernetesVersion } : {}),
      config_patches: [JSON.stringify(clusterPatch)],
    });
  }
  for (const n of nodes) {
    res("talos_machine_configuration_apply", n.key, {
      client_configuration: clientConfig,
      machine_configuration_input: `\${data.talos_machine_configuration.${n.role}.machine_configuration}`,
      node: ipOf(n),
      config_patches: [JSON.stringify({
        machine: {
          install: { disk: CATALOG.providers[n.provider].installDisk },
          network: { hostname: n.name },
          // Lets the autoscaler match this Kubernetes node to its machine.
          kubelet: { extraArgs: { "provider-id": providerId(spec.name, n.name) } },
        },
      })],
    });
  }
  res("talos_machine_bootstrap", "this", {
    client_configuration: clientConfig,
    node: ipOf(first),
    depends_on: [`talos_machine_configuration_apply.${first.key}`],
  });
  res("talos_cluster_kubeconfig", "this", {
    client_configuration: clientConfig,
    node: ipOf(first),
    depends_on: ["talos_machine_bootstrap.this"],
  });
  dat("talos_client_configuration", "this", {
    cluster_name: spec.name,
    client_configuration: clientConfig,
    endpoints: cps.map(ipOf),
    nodes: nodes.map(ipOf),
  });

  const versions: Record<string, Obj> = {
    hetzner: { hcloud: { source: "hetznercloud/hcloud", version: "~> 1.70" } },
    vultr: { vultr: { source: "vultr/vultr", version: "~> 2.34" } },
    digitalocean: { digitalocean: { source: "digitalocean/digitalocean", version: "~> 2.109" } },
  };
  return {
    "//": `Generated by stardust from the spec of cluster '${spec.name}'. Do not edit; change the spec instead.`,
    terraform: {
      ...(backend ? { backend } : {}),
      required_version: ">= 1.8.0",
      required_providers: Object.assign({ talos: { source: "siderolabs/talos", version: "~> 0.12" } }, ...used.map((p) => versions[p])),
    },
    data,
    resource,
    output: {
      api_endpoint: { value: `https://${endpoint}:6443` },
      nodes: { value: Object.fromEntries(nodes.map((n) => [n.name, ipOf(n)])) },
      kubeconfig: { value: "${talos_cluster_kubeconfig.this.kubeconfig_raw}", sensitive: true },
      talosconfig: { value: "${data.talos_client_configuration.this.talos_config}", sensitive: true },
    },
  };
}
