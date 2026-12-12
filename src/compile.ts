import { ADDONS, ARMOR_RANGES_PER_RULE, awsZone, CATALOG, DETACH_SECONDS, gcpZone, instanceFor } from "./catalog.js";
import { createHash } from "node:crypto";
import { CLOUD_PROVIDER, requiredProviders, TOFU_VERSION } from "./tofu-providers.js";
import { expandLbs, expandNodes, providerId, type Lb, type Node, type Provider, type Spec } from "./spec.js";
import { cacheImageName, MIRROR_VAR } from "./cache/spec.js";
import { imageVariables, installerOf, SCHEMATIC, VULTR_ISO_VAR } from "./talos-image.js";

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
  gcp: (n) => `\${google_compute_address.${n.key}.address}`,
  aws: (n) => `\${aws_eip.${n.key}.public_ip}`,
};

const lbIp: Record<Provider, (l: Lb) => string> = {
  hetzner: (l) => `\${hcloud_load_balancer.${l.key}.ipv4}`,
  vultr: (l) => `\${vultr_load_balancer.${l.key}.ipv4}`,
  digitalocean: (l) => `\${digitalocean_loadbalancer.${l.key}.ip}`,
  gcp: (l) => `\${google_compute_global_address.${l.key}.address}`,
  aws: (l) => `\${aws_eip.${l.key}.public_ip}`,
};

const ipOf = (n: Node) => nodeIp[n.provider](n);
/** Only what comes through that load balancer, in a Vultr firewall rule; nothing for the other sources. */
const vultrSource = (s: Source): Obj => {
  if (s.kind !== "lb") return {};
  const balancer = `vultr_load_balancer.${s.lb.key}.id`;
  return {
    source: `\${${balancer}}`,
    // Vultr answers "loadbalancer" where its id was given, which would replace the rule on every plan.
    // Another load balancer still replaces it.
    lifecycle: { ignore_changes: ["source"], replace_triggered_by: [balancer] },
  };
};
const isStatic = (s: Source) => s.kind === "cidr" || s.kind === "any";

/**
 * Format of the generated Talos machine configuration. From v1.12 on Talos moves
 * hostname, kubelet, install and discovery to separate documents, which conflict
 * with the patches below. Newer Talos versions still read this format.
 */
const TALOS_CONFIG_FORMAT = "v1.11.0";

const chunks = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** The Cloud Armor policy of an API load balancer on Google Cloud: only these addresses get through. */
function apiAccessPolicy(name: string, allowed: string[]): Obj {
  const rule = (action: string, priority: number, ranges: string[], description: string) => ({
    action, priority, description, match: [{ versioned_expr: "SRC_IPS_V1", config: [{ src_ip_ranges: ranges }] }],
  });
  return {
    name,
    rule: [
      ...chunks(allowed, ARMOR_RANGES_PER_RULE).map((ranges, i) => rule("allow", 1000 + i, ranges, "Administrators and nodes")),
      rule("deny(403)", 2147483647, ["*"], "Everyone else"),
    ],
  };
}

/** AWS names load balancers and target groups with 32 characters at most: longer ones keep their start and a hash. */
const awsName = (name: string): string => (name.length <= 32 ? name : `${name.slice(0, 25)}-${createHash("sha256").update(name).digest("hex").slice(0, 6)}`);

/** Where the official Talos images of each release are listed, by cloud, region and architecture. */
const talosImages = (talosVersion: string) => `https://github.com/siderolabs/talos/releases/download/${talosVersion}/cloud-images.json`;

interface AwsCtx {
  spec: Spec;
  nodes: Node[];
  lbs: Lb[];
  rules: Rule[];
  talosVersion: string;
  res: (type: string, name: string, body: Obj) => void;
  dat: (type: string, name: string, body: Obj) => void;
}

/** The ingress rule of a security group for one source of a rule. */
function awsIngress(group: string, r: Rule, s: Source, i: number): [string, Obj] {
  const base = { security_group_id: `\${aws_security_group.${group}.id}`, ip_protocol: r.proto, from_port: r.port, to_port: r.port, description: r.note };
  if (s.kind === "lb") return [`${r.id}_${s.lb.key}`, { ...base, referenced_security_group_id: `\${aws_security_group.${s.lb.key}.id}` }];
  if (s.kind === "node") return [`${r.id}_${s.node.key}`, { ...base, cidr_ipv4: `${ipOf(s.node)}/32` }];
  return s.kind === "any" ? [`${r.id}_any`, { ...base, cidr_ipv4: "0.0.0.0/0" }] : [`${r.id}_cidr_${i}`, { ...base, cidr_ipv4: s.cidr }];
}

/** A network of the cluster's own, with one public subnet in one zone. */
function awsNetwork({ spec, res }: AwsCtx): void {
  res("aws_vpc", "cluster", { cidr_block: "10.0.0.0/16", enable_dns_support: true, enable_dns_hostnames: true, tags: { Name: spec.name } });
  res("aws_internet_gateway", "cluster", { vpc_id: "${aws_vpc.cluster.id}", tags: { Name: spec.name } });
  res("aws_subnet", "cluster", {
    vpc_id: "${aws_vpc.cluster.id}", cidr_block: "10.0.0.0/20", availability_zone: awsZone(spec.region, spec.providers.aws?.zone),
    tags: { Name: spec.name },
  });
  res("aws_route_table", "cluster", { vpc_id: "${aws_vpc.cluster.id}", tags: { Name: spec.name } });
  res("aws_route", "internet", { route_table_id: "${aws_route_table.cluster.id}", destination_cidr_block: "0.0.0.0/0", gateway_id: "${aws_internet_gateway.cluster.id}" });
  res("aws_route_table_association", "cluster", { subnet_id: "${aws_subnet.cluster.id}", route_table_id: "${aws_route_table.cluster.id}" });
}

/** A security group that lets out everything; what it lets in is in rules of its own. */
function awsGroup({ res }: AwsCtx, key: string, name: string, description: string): void {
  res("aws_security_group", key, { name, description, vpc_id: "${aws_vpc.cluster.id}", tags: { Name: name } });
  res("aws_vpc_security_group_egress_rule", `${key}_out`, { security_group_id: `\${aws_security_group.${key}.id}`, ip_protocol: "-1", cidr_ipv4: "0.0.0.0/0" });
}

/** The official Talos image of the region, read from the release when the spec gives none. */
function awsImage({ spec, talosVersion, dat }: AwsCtx): string {
  const given = spec.providers.aws?.ami;
  if (given) return given;
  const pick = `[for i in jsondecode(self.response_body) : i.id if i.cloud == "aws" && i.region == "${spec.region}" && i.arch == "amd64"]`;
  dat("http", "talos_images", {
    url: talosImages(talosVersion),
    lifecycle: {
      postcondition: [
        { condition: "${self.status_code == 200}", error_message: `Could not read the list of Talos ${talosVersion} images (${talosImages(talosVersion)}).` },
        { condition: `\${length(${pick}) == 1}`, error_message: `Talos ${talosVersion} has no official image in ${spec.region}: choose another region, or give providers.aws.ami.` },
      ],
    },
  });
  return `\${one([for i in jsondecode(data.http.talos_images.response_body) : i.id if i.cloud == "aws" && i.region == "${spec.region}" && i.arch == "amd64"])}`;
}

/** The machines: each with a fixed address of its own (an Elastic IP), so it survives the stop and start of a resize. */
function awsMachines(ctx: AwsCtx): void {
  const { spec, nodes, res } = ctx;
  const ami = awsImage(ctx);
  for (const n of nodes) {
    const size = instanceFor("aws", n.size);
    res("aws_eip", n.key, { domain: "vpc", tags: { Name: n.name } });
    res("aws_instance", n.key, {
      ami,
      instance_type: size.type,
      subnet_id: "${aws_subnet.cluster.id}",
      vpc_security_group_ids: ["${aws_security_group.nodes.id}"],
      // Its address is the Elastic IP, associated below; until then it has none.
      associate_public_ip_address: false,
      root_block_device: [{ volume_size: size.diskGb, volume_type: "gp3", tags: { Name: n.name, "stardust-cluster": spec.name } }],
      tags: { Name: n.name, "stardust-role": n.role, "stardust-group": n.group },
      // A new Talos version is an upgrade in place, not new machines: the image only counts when a machine is made.
      lifecycle: { ignore_changes: ["ami"] },
    });
    res("aws_eip_association", n.key, { instance_id: `\${aws_instance.${n.key}.id}`, allocation_id: `\${aws_eip.${n.key}.id}` });
  }
}

/** A Network Load Balancer per load balancer of the spec, with a fixed address and a security group of its own. */
function awsBalancers(ctx: AwsCtx): void {
  const { spec, nodes, lbs, res } = ctx;
  for (const lb of lbs) {
    awsGroup(ctx, lb.key, `${spec.name}-${lb.key.replace(/_/g, "-")}`, `Load balancer ${lb.name}`);
    // Who may use the API is decided here: the nodes accept whatever comes through the load balancer.
    const from = lb.kind === "api" ? [...spec.adminCidrs, ...nodes.map((n) => `${ipOf(n)}/32`)] : ["0.0.0.0/0"];
    for (const p of lb.ports) {
      from.forEach((cidr, i) =>
        res("aws_vpc_security_group_ingress_rule", `${lb.key}_${p.listen}_${i}`, {
          security_group_id: `\${aws_security_group.${lb.key}.id}`, ip_protocol: "tcp", from_port: p.listen, to_port: p.listen, cidr_ipv4: cidr,
        }));
    }
    res("aws_eip", lb.key, { domain: "vpc", tags: { Name: lb.name } });
    res("aws_lb", lb.key, {
      name: awsName(lb.name), load_balancer_type: "network", internal: false,
      // A load balancer made without a security group can never get one.
      security_groups: [`\${aws_security_group.${lb.key}.id}`],
      subnet_mapping: [{ subnet_id: "${aws_subnet.cluster.id}", allocation_id: `\${aws_eip.${lb.key}.id}` }],
    });
    for (const p of lb.ports) {
      const key = `${lb.key}_${p.listen}`;
      res("aws_lb_target_group", key, {
        name: awsName(`${lb.name}-${p.listen}`), port: p.target, protocol: "TCP", vpc_id: "${aws_vpc.cluster.id}", target_type: "instance",
        // Stardust drains a node and waits for the balancer before it leaves, as on Google Cloud.
        deregistration_delay: String(DETACH_SECONDS),
        // With the client's address kept, a node cannot reach itself through the balancer, and the control plane
        // reaches the API through it (AWS: "NAT loopback is not supported when client IP preservation is enabled").
        preserve_client_ip: "false",
        health_check: [{ protocol: "TCP", port: String(p.target) }],
      });
      res("aws_lb_listener", key, {
        load_balancer_arn: `\${aws_lb.${lb.key}.arn}`, port: p.listen, protocol: "TCP",
        default_action: [{ type: "forward", target_group_arn: `\${aws_lb_target_group.${key}.arn}` }],
      });
      for (const n of nodes.filter((x) => x.group === lb.group && !x.detached)) {
        res("aws_lb_target_group_attachment", `${key}_${n.key}`, { target_group_arn: `\${aws_lb_target_group.${key}.arn}`, target_id: `\${aws_instance.${n.key}.id}`, port: p.target });
      }
    }
  }
}

/** A cluster on AWS: plain EC2 machines with the official Talos image, over a network of its own. */
function compileAws(ctx: AwsCtx): void {
  awsNetwork(ctx);
  awsGroup(ctx, "nodes", `${ctx.spec.name}-nodes`, `Nodes of ${ctx.spec.name}`);
  // Nodes talk to each other over the private network; nothing else gets in unless a rule below allows it.
  ctx.res("aws_vpc_security_group_ingress_rule", "internal", { security_group_id: "${aws_security_group.nodes.id}", ip_protocol: "-1", referenced_security_group_id: "${aws_security_group.nodes.id}" });
  for (const r of ctx.rules.map((x) => ({ ...x, sources: x.sources.filter((s) => s.kind !== "lb" || s.lb.provider === "aws") }))) {
    r.sources.forEach((s, i) => ctx.res("aws_vpc_security_group_ingress_rule", ...awsIngress("nodes", r, s, i)));
  }
  awsMachines(ctx);
  awsBalancers(ctx);
}

/** The settings of the OpenTofu provider of the spec's cloud, where it takes the location from the spec. */
function providerBlock(spec: Spec): Obj {
  if (spec.provider === "gcp") return { provider: { google: { region: spec.region, zone: gcpZone(spec.region, spec.providers.gcp?.zone) } } };
  // Every resource carries the tag of its cluster, which power_on and the inventory find it by.
  if (spec.provider === "aws") return { provider: { aws: { region: spec.region, default_tags: [{ tags: { "stardust-cluster": spec.name } }] } } };
  return {};
}

/** The longest a crashing container waits before its next restart (Kubernetes' own is 300 s). */
const MAX_RESTART_WAIT = "30s";

/** The kubelet takes that setting from Kubernetes 1.35, the default of the Talos stardust uses; an older pinned version does not. */
const restartCapped = (spec: Spec): boolean => {
  const [major = 0, minor = 0] = (spec.kubernetesVersion ?? "1.35.0").split(".").map(Number);
  return major > 1 || (major === 1 && minor >= 35);
};

/** The kubelet settings every node shares. */
/**
 * containerd unpacks an image without flushing it to the disk, so a machine that loses power in the
 * minutes after a pull keeps the image with files full of zeros: its containers then end with code 139
 * or "exec format error", and Kubernetes never pulls it again. Seen on Vultr on 2026-12-07 (a halt, and
 * the reboot of detaching the ISO): the disk controller stopped, and no disk attached or detached.
 * With this, containerd flushes the file system when a pull ends, before saying the image is there.
 */
const CRI_SYNC = {
  path: "/etc/cri/conf.d/20-customization.part",
  op: "create",
  content: "[plugins.'io.containerd.cri.v1.images']\n  image_pull_with_sync_fs = true\n",
};

function kubeletPatch(spec: Spec): Obj {
  // Lets metrics-server reach kubelets over verified TLS.
  const kubelet: Obj = { extraArgs: { "rotate-server-certificates": "true" } };
  // A container that keeps exiting (a queue worker while its database is away) waits at most this
  // long between restarts instead of 5 minutes, so it is back soon after what it needs.
  if (restartCapped(spec)) kubelet.extraConfig = { crashLoopBackOff: { maxContainerRestartPeriod: MAX_RESTART_WAIT } };
  return kubelet;
}

/**
 * Compiles a spec into an OpenTofu configuration in JSON syntax.
 *
 * Every node gets a public IPv4, for administration, and is protected by the
 * provider firewall. How nodes talk to each other depends on the provider:
 * over those public addresses encrypted with Talos KubeSpan (WireGuard), or
 * over the provider's private network where the catalog says so.
 *
 * `nodes` overrides the node list derived from the spec; a rollout uses it for
 * intermediate states where nodes of one group differ in size. `backend` is
 * the state backend block; without it the state stays on disk.
 */
/** Whether node ports answer on the public addresses too: for inbound rules, and the database ports of a pair. */
export const nodePortsPublic = (spec: Spec): boolean => !!spec.inbound?.length || !!spec.pair?.databases.length;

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
  const mesh = CATALOG.providers[spec.provider].network === "mesh";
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
    ...(mesh ? [{ id: "kubespan", note: "KubeSpan WireGuard", proto: "udp", port: 51820, sources: [{ kind: "any" }] } as Rule] : []),
    ...(spec.inbound ?? []).map((r): Rule => ({
      id: `inbound_${r.port}`, note: r.note ?? `Port ${r.port}`, proto: "tcp", port: r.port,
      sources: r.from.map((cidr) => ({ kind: "cidr", cidr }) as Source),
    })),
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
  if (used.includes("vultr") || (used.includes("digitalocean") && !spec.cache)) {
    res("talos_image_factory_schematic", "this", { schematic: SCHEMATIC });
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
        // A resize changes CPU and RAM only; a grown disk cannot shrink, which would rule out resizing back down.
        keep_disk: true,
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
      for (const n of mine.filter((x) => x.group === lb.group && !x.detached)) {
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
    // The factory answers the download with a redirect to a signed address that lasts an hour, and Vultr
    // does not follow redirects: plan resolves it (talos-image.ts) and gives it here. The address changes
    // on every plan, so it is ignored once the image exists; a new Talos version or schematic replaces it.
    res("terraform_data", "talos_iso", { input: "${data.talos_image_factory_urls.vultr.urls.iso}" });
    res("vultr_iso_private", "talos", {
      url: `\${var.${VULTR_ISO_VAR} != "" ? var.${VULTR_ISO_VAR} : data.talos_image_factory_urls.vultr.urls.iso}`,
      lifecycle: { ignore_changes: ["url"], replace_triggered_by: ["terraform_data.talos_iso"] },
    });
    // An empty Vultr firewall group denies all inbound traffic, so nodes are closed until rules land.
    res("vultr_firewall_group", "cluster", { description: clusterTag });
    for (const r of rulesFor("vultr")) {
      r.sources.forEach((s, i) => {
        const [subnet, size] =
          s.kind === "any" ? ["0.0.0.0", 0]
          : s.kind === "cidr" ? [s.cidr.split("/")[0], Number(s.cidr.split("/")[1])]
          : s.kind === "node" ? [ipOf(s.node), 32]
          // A Vultr load balancer does not reach the nodes from its public address: the rule names it as its
          // source (seen on 2026-12-07: with the address, the balancer answered nothing).
          : ["0.0.0.0", 0];
        const suffix = s.kind === "node" ? s.node.key : s.kind === "lb" ? s.lb.key : s.kind === "any" ? "any" : `cidr_${i}`;
        res("vultr_firewall_rule", `${r.id}_${suffix}`, {
          firewall_group_id: "${vultr_firewall_group.cluster.id}",
          protocol: r.proto, ip_type: "v4", subnet, subnet_size: size, port: String(r.port), notes: r.note,
          ...vultrSource(s),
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
        // apply detaches the ISO once Talos is installed (vultr-iso.ts): that is not a change to undo.
        lifecycle: { ignore_changes: ["iso_id"] },
      });
    }
    for (const lb of lbs.filter((l) => l.provider === "vultr")) {
      res("vultr_load_balancer", lb.key, {
        region: lb.region,
        label: lb.name,
        forwarding_rules: lb.ports.map((p) => ({ frontend_protocol: "tcp", frontend_port: p.listen, backend_protocol: "tcp", backend_port: p.target })),
        health_check: [{ protocol: "tcp", port: lb.ports[0]!.target }],
        // A TCP check has no path, and Vultr answers it empty where the provider expects "/": a change on every plan.
        lifecycle: { ignore_changes: ["health_check[0].path"] },
        // Vultr answers the attached servers sorted by id: in node order, every plan would show a change, and the
        // address of the balancer, unknown during that change, would make every Talos configuration look changed too.
        attached_instances: `\${sort([${mine.filter((x) => x.group === lb.group && !x.detached).map((n) => `vultr_instance.${n.key}.id`).join(", ")}])}`,
        // Nodes accept whatever comes through the load balancer, so who may use the API is decided here too.
        ...(lb.kind === "api"
          ? { firewall_rules: [...spec.adminCidrs, ...nodes.map((n) => `${ipOf(n)}/32`)].map((source) => ({ port: lb.ports[0]!.listen, ip_type: "v4", source })) }
          : {}),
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

    if (!spec.cache) factoryUrls("digitalocean", "digital-ocean");
    res("digitalocean_tag", "cluster", { name: clusterTag });
    // With a cache, the image it keeps in the account (cache/); without, one uploaded for this cluster.
    if (spec.cache) {
      dat("digitalocean_image", "talos", { name: cacheImageName(talosVersion), source: "user" });
    } else {
      res("digitalocean_custom_image", "talos", {
        name: `${spec.name}-talos-${talosVersion}`,
        url: "${data.talos_image_factory_urls.digitalocean.urls.disk_image}",
        regions: [...new Set(mine.map((n) => n.region))],
        distribution: "Unknown OS",
      });
    }
    const talosImage = spec.cache ? "data.digitalocean_image.talos" : "digitalocean_custom_image.talos";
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
    // DigitalOcean can drop the tag from a new firewall when a tag with the same name was just
    // deleted, which leaves the nodes unprotected. Checked before they exist, and once they do.
    const checkAttached = (name: string, firewall: string, after: string[]) =>
      dat("digitalocean_firewall", name, {
        firewall_id: `\${digitalocean_firewall.${firewall}.id}`,
        depends_on: [`digitalocean_firewall.${firewall}`, ...after],
        lifecycle: {
          postcondition: [{
            condition: `\${contains(self.tags, "${clusterTag}")}`,
            error_message: `DigitalOcean detached the firewall ${spec.name}-${firewall} from the nodes. Run plan and apply again to attach it.`,
          }],
        },
      });
    checkAttached("before", "base", [talosImage]);
    const droplets = mine.map((n) => `digitalocean_droplet.${n.key}`);
    checkAttached("base", "base", droplets);
    checkAttached("peers", "peers", droplets);
    // DigitalOcean asks for an SSH key on a custom image, though Talos has no SSH. Without the user's, one of the
    // cluster's own that nobody uses: the user uploads nothing (seen in the test with a new user, 2026-12-08).
    const given = spec.providers.digitalocean?.sshKeys ?? [];
    if (!given.length) {
      res("tls_private_key", "do_ssh", { algorithm: "ED25519" });
      res("digitalocean_ssh_key", "this", { name: `stardust-${spec.name}`, public_key: "${tls_private_key.do_ssh.public_key_openssh}" });
    }
    for (const n of mine) {
      res("digitalocean_droplet", n.key, {
        name: n.name,
        size: instanceFor("digitalocean", n.size).type,
        // A resize changes CPU and RAM only; a grown disk cannot shrink, which would rule out resizing back down.
        resize_disk: false,
        region: n.region,
        image: `\${${talosImage}.id}`,
        tags: ["${digitalocean_tag.cluster.id}"],
        ssh_keys: given.length ? given : ["${digitalocean_ssh_key.this.fingerprint}"],
        // The tag-based firewall must exist before the droplet boots.
        depends_on: ["data.digitalocean_firewall.before"],
      });
    }
    for (const lb of lbs.filter((l) => l.provider === "digitalocean")) {
      res("digitalocean_loadbalancer", lb.key, {
        name: lb.name,
        region: lb.region,
        forwarding_rule: lb.ports.map((p) => ({ entry_protocol: "tcp", entry_port: p.listen, target_protocol: "tcp", target_port: p.target })),
        healthcheck: [{ protocol: "tcp", port: lb.ports[0]!.target }],
        droplet_ids: mine.filter((x) => x.group === lb.group && !x.detached).map((n) => `\${digitalocean_droplet.${n.key}.id}`),
        // Nodes accept whatever comes through the load balancer, so who may use the API is decided here too.
        ...(lb.kind === "api" ? { firewall: [{ allow: [...spec.adminCidrs.map((c) => `cidr:${c}`), ...nodes.map((n) => `ip:${ipOf(n)}`)] }] } : {}),
      });
    }
  }

  // ---- Google Cloud --------------------------------------------------------
  if (used.includes("gcp")) {
    const zone = gcpZone(spec.region, spec.providers.gcp?.zone);
    // Google only imports images from its own storage, so the Talos image is uploaded once, out of band.
    const image = spec.providers.gcp?.image ?? `talos-${talosVersion.replace(/\./g, "-")}`;
    // Where Google's load balancers and their health checks connect from.
    const fromLoadBalancers = ["35.191.0.0/16", "130.211.0.0/22"];
    const network = "default";

    // Nodes talk to each other over the private network. Nothing else gets in unless a rule below allows it.
    res("google_compute_firewall", "internal", {
      name: `${spec.name}-internal`, network, allow: [{ protocol: "all" }], source_tags: [clusterTag], target_tags: [clusterTag],
    });
    for (const r of rulesFor("gcp")) {
      const ranges = r.sources.flatMap((s) =>
        s.kind === "any" ? ["0.0.0.0/0"] : s.kind === "cidr" ? [s.cidr] : s.kind === "node" ? [`${ipOf(s.node)}/32`] : fromLoadBalancers,
      );
      res("google_compute_firewall", r.id, {
        name: `${spec.name}-${r.id.replace(/_/g, "-")}`, network,
        allow: [{ protocol: r.proto, ports: [String(r.port)] }],
        source_ranges: [...new Set(ranges)],
        target_tags: [clusterTag],
        description: r.note,
      });
    }
    for (const n of nodes) {
      // Reserved, so the address survives the stop and start of a resize.
      res("google_compute_address", n.key, { name: n.name, region: spec.region });
      res("google_compute_instance", n.key, {
        name: n.name,
        machine_type: instanceFor("gcp", n.size).type,
        zone,
        tags: [clusterTag],
        labels: { "stardust-cluster": spec.name, "stardust-role": n.role, "stardust-group": n.group },
        // Lets a size change stop and start the machine instead of failing.
        allow_stopping_for_update: true,
        boot_disk: [{ initialize_params: [{ image, size: instanceFor("gcp", n.size).diskGb, type: "pd-balanced" }] }],
        network_interface: [{ network, access_config: [{ nat_ip: ipOf(n) }] }],
        // The disk driver attaches the volumes; without this every apply detached them from under the databases
        // (seen on 2026-12-08: a rollout that only opened a port left PostgreSQL with I/O errors).
        lifecycle: { ignore_changes: ["attached_disk"] },
      });
    }
    for (const lb of lbs) {
      // A TCP proxy load balancer, as in the Talos guide for Google Cloud: one backend per port over an unmanaged group.
      res("google_compute_instance_group", lb.key, {
        name: lb.name, zone,
        instances: nodes.filter((x) => x.group === lb.group && !x.detached).map((n) => `\${google_compute_instance.${n.key}.self_link}`),
        named_port: lb.ports.map((p) => ({ name: `tcp${p.target}`, port: p.target })),
      });
      res("google_compute_global_address", lb.key, { name: lb.name });
      // Nodes accept whatever comes through the load balancer, so who may use the API is decided here too.
      if (lb.kind === "api") res("google_compute_security_policy", lb.key, apiAccessPolicy(lb.name, [...spec.adminCidrs, ...nodes.map((n) => `${ipOf(n)}/32`)]));
      for (const p of lb.ports) {
        const key = `${lb.key}_${p.listen}`;
        const name = `${lb.name}-${p.listen}`;
        res("google_compute_health_check", key, { name, tcp_health_check: [{ port: p.target }] });
        res("google_compute_backend_service", key, {
          name, protocol: "TCP", port_name: `tcp${p.target}`, timeout_sec: 300,
          // Google waits this long before a machine leaves the group, 300 s by default and once per port: past the
          // 6 minutes OpenTofu waits, so rollout and the autoscaler failed to take a node out (seen on 2026-12-07).
          // Stardust already drains the node and waits for the balancer before that.
          connection_draining_timeout_sec: DETACH_SECONDS,
          health_checks: [`\${google_compute_health_check.${key}.id}`],
          security_policy: lb.kind === "api" ? `\${google_compute_security_policy.${lb.key}.id}` : undefined,
          backend: [{ group: `\${google_compute_instance_group.${lb.key}.self_link}` }],
        });
        res("google_compute_target_tcp_proxy", key, { name, backend_service: `\${google_compute_backend_service.${key}.id}` });
        res("google_compute_global_forwarding_rule", key, {
          name, ip_address: lbIp.gcp(lb), port_range: String(p.listen), target: `\${google_compute_target_tcp_proxy.${key}.id}`,
        });
      }
    }
  }

  // ---- AWS -----------------------------------------------------------------
  if (used.includes("aws")) compileAws({ spec, nodes, lbs, rules, talosVersion, res, dat });

  // ---- Talos and Kubernetes -----------------------------------------------
  const cps = nodes.filter((n) => n.role === "controlplane");
  const first = cps[0]!;
  const workers = nodes.filter((n) => n.role === "worker");
  const endpoint = `${apiLb ? lbIp[apiLb.provider](apiLb) : ipOf(first)}:${apiLb ? apiLb.ports[0]!.listen : 6443}`;
  const clientConfig = "${talos_machine_secrets.this.client_configuration}";
  const clusterPatch = {
    machine: {
      ...(mesh ? {
        // Pod traffic also goes through the mesh. On DigitalOcean flannel announced an internal address of the
        // public interface and pods on other nodes were unreachable; this fixed it on real nodes.
        network: { kubespan: { enabled: true, advertiseKubernetesNetworks: true } },
      } : {}),
      kubelet: kubeletPatch(spec),
      files: [CRI_SYNC],
    },
    cluster: {
      discovery: { enabled: true },
      extraManifests: [ADDONS.kubeletServingCertApprover, ADDONS.metricsServer],
      ...(workers.length === 0 ? { allowSchedulingOnControlPlanes: true } : {}),
      // kube-proxy in nftables mode serves node ports only on the primary address, the private one
      // where there is a private network. An inbound port must answer on the public one too; the
      // provider firewall still lets in only the ports and addresses the spec lists.
      // A cluster of a pair with databases has it from the start: their port opens to the other later (pair.ts).
      ...(nodePortsPublic(spec) ? { proxy: { extraArgs: { "nodeport-addresses": "0.0.0.0/0" } } } : {}),
    },
  };

  res("talos_machine_secrets", "this", { talos_version: talosVersion });
  for (const type of ["controlplane", ...(workers.length ? ["worker"] : [])]) {
    dat("talos_machine_configuration", type, {
      cluster_name: spec.name,
      cluster_endpoint: `https://${endpoint}`,
      machine_type: type,
      machine_secrets: "${talos_machine_secrets.this.machine_secrets}",
      talos_version: TALOS_CONFIG_FORMAT,
      ...(spec.kubernetesVersion ? { kubernetes_version: spec.kubernetesVersion } : {}),
      config_patches: [JSON.stringify(clusterPatch)],
    });
  }
  // With a cache, one more patch when its registry gives one (cache/registry.ts): the mirrors the node pulls through.
  const local: Record<string, string> = {};
  const withMirrors = (patch: string): string[] | string => {
    if (!spec.cache) return [patch];
    const name = `patch_${Object.keys(local).length}`;
    local[name] = patch;
    return `\${concat([local.${name}], var.${MIRROR_VAR} != "" ? [var.${MIRROR_VAR}] : [])}`;
  };
  for (const n of nodes) {
    res("talos_machine_configuration_apply", n.key, {
      client_configuration: clientConfig,
      machine_configuration_input: `\${data.talos_machine_configuration.${n.role}.machine_configuration}`,
      node: ipOf(n),
      config_patches: withMirrors(JSON.stringify({
        machine: {
          install: { disk: CATALOG.providers[n.provider].installDisk, ...installerOf(n.provider) },
          // On a private network the public address is not on the machine, so Talos must be told it answers there.
          ...(mesh ? {} : { certSANs: [ipOf(n)] }),
          network: { hostname: n.name },
          // AWS keeps a time server on every machine (the Talos guide for AWS).
          ...(n.provider === "aws" ? { time: { servers: ["169.254.169.123"] } } : {}),
          // Lets the autoscaler match this Kubernetes node to its machine.
          kubelet: { extraArgs: { "provider-id": providerId(spec.name, n.name) } },
        },
      })),
      // The address answers only once it is associated with the machine.
      ...(n.provider === "aws" ? { depends_on: [`aws_eip_association.${n.key}`] } : {}),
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

  return {
    "//": `Generated by stardust from the spec of cluster '${spec.name}'. Do not edit; change the spec instead.`,
    terraform: {
      ...(backend ? { backend } : {}),
      required_version: TOFU_VERSION,
      required_providers: requiredProviders("talos", ...used.map((p) => CLOUD_PROVIDER[p]), ...(resource.tls_private_key ? ["tls" as const] : []), ...(data.http ? ["http" as const] : [])),
    },
    // Credentials and project come from the environment; the location comes from the spec.
    ...providerBlock(spec),
    // The mirrors of the cache's registry come from outside the spec: its address and password exist once it is created.
    ...(spec.cache ? { variable: { [MIRROR_VAR]: { type: "string", default: "", sensitive: true } }, locals: local } : imageVariables(used)),
    ...(Object.keys(data).length ? { data } : {}),
    resource,
    output: {
      api_endpoint: { value: `https://${endpoint}` },
      nodes: { value: Object.fromEntries(nodes.map((n) => [n.name, ipOf(n)])) },
      // Where the visitors of a pool arrive: what Cloudflare sends them to (standby.ts).
      load_balancers: { value: Object.fromEntries(lbs.filter((l) => l.kind === "pool").map((l) => [l.group, lbIp[l.provider](l)])) },
      kubeconfig: { value: "${talos_cluster_kubeconfig.this.kubeconfig_raw}", sensitive: true },
      talosconfig: { value: "${data.talos_client_configuration.this.talos_config}", sensitive: true },
    },
  };
}
