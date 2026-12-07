import { CATALOG } from "../catalog.js";
import { serverSource } from "./server.js";
import { TELEMETRY_MACHINE, WITNESS_MACHINES, type Witness } from "./spec.js";
import { telemetryFiles, volumeName } from "./telemetry.js";

type Obj = Record<string, unknown>;

/** Bun on the witness: a release, checked against its published digest. */
export const WITNESS_BUN = {
  version: "1.4.5",
  url: "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64-baseline.zip",
  sha256: "dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463",
  folder: "bun-linux-x64-baseline",
};

const b64 = (s: string) => Buffer.from(s).toString("base64");

/**
 * The service: Bun runs the server as a user made up for it, which can open
 * port 443 and write only its own state folder. systemd hands it the key of
 * the certificate, which only root can read on disk.
 */
const UNIT = `[Unit]
Description=stardust witness
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/bun /opt/stardust-witness/server.js
EnvironmentFile=/etc/stardust-witness/env
LoadCredential=tls.crt:/etc/stardust-witness/tls.crt
LoadCredential=tls.key:/etc/stardust-witness/tls.key
Environment=BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
DynamicUser=yes
StateDirectory=stardust-witness
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`;

/**
 * PowerDNS for the zone of the witness (traffic/witness.ts): its records live
 * in LMDB and change only through its HTTP API, which listens on the machine
 * alone and which the witness's server calls. Port 53 is its own: a stub
 * resolver there is turned off, and the machine resolves through it instead.
 */
export function dnsSetup(dns: NonNullable<Witness["dns"]>): string {
  return `#!/bin/sh
set -eu
. /etc/stardust-witness/env
if systemctl is-active --quiet systemd-resolved; then
  mkdir -p /etc/systemd/resolved.conf.d
  printf '[Resolve]\\nDNSStubListener=no\\n' >/etc/systemd/resolved.conf.d/stardust.conf
  systemctl restart systemd-resolved
  ln -sf /run/systemd/resolve/resolv.conf /etc/resolv.conf
fi
rm -f /etc/powerdns/pdns.d/*.conf
cat > /etc/powerdns/pdns.conf <<EOF
launch=lmdb
lmdb-filename=/var/lib/powerdns/pdns.lmdb
enable-lua-records=yes
local-address=0.0.0.0
local-port=53
api=yes
api-key=$PDNS_API_KEY
webserver=yes
webserver-address=127.0.0.1
webserver-port=8081
webserver-allow-from=127.0.0.1
default-soa-content=${dns.nameserver}. hostmaster.${dns.zone}. 0 10800 3600 604800 30
EOF
chown root:pdns /etc/powerdns/pdns.conf
chmod 0640 /etc/powerdns/pdns.conf
systemctl enable pdns
systemctl restart pdns
`;
}

/**
 * What the machine does on its first boot (cloud-init): security updates on
 * their own, Bun, the server, its settings and certificate, and the service;
 * PowerDNS when the witness answers a zone; VictoriaMetrics and Grafana when it
 * keeps telemetry. The settings and the key come from OpenTofu (the variable
 * and the tls provider), so they are not in the generated file.
 */
export function cloudInit(w?: Witness): string {
  const dns = w?.dns;
  const telemetry = w?.telemetry ? telemetryFiles(w) : [];
  const file = (path: string, content: string, mode = "0644") =>
    `- path: ${path}\n  permissions: "${mode}"\n  encoding: b64\n  content: ${content}`;
  const install = [
    `curl -fsSL --retry 5 -o /tmp/bun.zip ${WITNESS_BUN.url}`,
    `echo '${WITNESS_BUN.sha256}  /tmp/bun.zip' | sha256sum -c -`,
    "unzip -o -q /tmp/bun.zip -d /tmp",
    `install -m 0755 /tmp/${WITNESS_BUN.folder}/bun /usr/local/bin/bun`,
  ].join(" && ");
  return [
    "#cloud-config",
    "package_update: true",
    "package_upgrade: true",
    `packages: [curl, unzip, unattended-upgrades${dns ? ", pdns-server, pdns-backend-lmdb" : ""}]`,
    "write_files:",
    file("/opt/stardust-witness/server.js", b64(serverSource())),
    file("/etc/stardust-witness/env", "${base64encode(var.settings)}", "0600"),
    file("/etc/stardust-witness/tls.crt", "${base64encode(tls_self_signed_cert.this.cert_pem)}", "0600"),
    file("/etc/stardust-witness/tls.key", "${base64encode(tls_private_key.this.private_key_pem)}", "0600"),
    file("/etc/systemd/system/stardust-witness.service", b64(UNIT)),
    ...(dns ? [file("/opt/stardust-witness/dns-setup.sh", b64(dnsSetup(dns)), "0700")] : []),
    ...telemetry.map(([p, content, mode]) => file(p, b64(content), mode)),
    "runcmd:",
    `- [sh, -c, "${install}"]`,
    ...(dns ? ["- [sh, /opt/stardust-witness/dns-setup.sh]"] : []),
    ...(telemetry.length ? ["- [sh, /opt/stardust-witness/telemetry-setup.sh]"] : []),
    "- [systemctl, daemon-reload]",
    "- [systemctl, enable, --now, stardust-witness]",
    "",
  ].join("\n");
}

/** The address the clusters reach the witness at: kept when the machine is replaced, so they need no change. */
const ADDRESS: Record<Witness["provider"], string> = {
  hetzner: "${hcloud_primary_ip.this.ip_address}",
  vultr: "${vultr_reserved_ip.this.subnet}",
  digitalocean: "${digitalocean_reserved_ip.this.ip_address}",
};

const EVERYWHERE = ["0.0.0.0/0", "::/0"];

/**
 * The witness as an OpenTofu configuration: one machine that only answers on
 * port 443, a fixed address, and a certificate for that address made here.
 * The clusters trust that certificate alone, so no domain or outside
 * certificate authority is needed. Changing the server or its settings
 * replaces the machine; the address and certificate stay.
 */
export function compileWitness(w: Witness): Obj {
  const resource: Record<string, Record<string, Obj>> = {};
  const res = (type: string, name: string, body: Obj) => ((resource[type] ??= {})[name] = body);
  const machine = w.telemetry ? TELEMETRY_MACHINE : WITNESS_MACHINES[w.provider];
  const name = `stardust-witness-${w.name}`;
  const address = ADDRESS[w.provider];
  const userData = cloudInit(w);
  /** Port 443 for the clusters; 53 too, over UDP and TCP, when it answers a zone. */
  const ports: { proto: "tcp" | "udp"; port: string; note: string }[] = [
    { proto: "tcp", port: "443", note: "Reports of the clusters" },
    ...(w.dns ? (["udp", "tcp"] as const).map((proto) => ({ proto, port: "53", note: `DNS of ${w.dns!.zone}` })) : []),
  ];

  res("tls_private_key", "this", { algorithm: "ECDSA", ecdsa_curve: "P256" });
  res("tls_self_signed_cert", "this", {
    private_key_pem: "${tls_private_key.this.private_key_pem}",
    subject: [{ common_name: name }],
    ip_addresses: [address],
    validity_period_hours: 10 * 365 * 24,
    // Its own authority: the clusters are given this certificate as the one to trust.
    is_ca_certificate: true,
    allowed_uses: ["digital_signature", "key_encipherment", "server_auth", "cert_signing"],
  });

  if (w.provider === "hetzner") {
    res("hcloud_primary_ip", "this", { name, type: "ipv4", location: w.region, auto_delete: false });
    res("hcloud_firewall", "this", { name, rule: ports.map((p) => ({ direction: "in", protocol: p.proto, port: p.port, source_ips: EVERYWHERE, description: p.note })) });
    res("hcloud_server", "this", {
      name, server_type: machine.type, image: "debian-13", location: w.region, user_data: userData,
      firewall_ids: ["${hcloud_firewall.this.id}"],
      public_net: [{ ipv4_enabled: true, ipv4: "${hcloud_primary_ip.this.id}", ipv6_enabled: false }],
      labels: { "stardust-witness": w.name },
    });
  } else if (w.provider === "vultr") {
    res("vultr_reserved_ip", "this", { label: name, region: w.region, ip_type: "v4" });
    res("vultr_firewall_group", "this", { description: name });
    for (const p of ports) {
      res("vultr_firewall_rule", p.port === "443" ? "https" : `dns_${p.proto}`, {
        firewall_group_id: "${vultr_firewall_group.this.id}", protocol: p.proto, ip_type: "v4", subnet: "0.0.0.0", subnet_size: 0, port: p.port, notes: p.note,
      });
    }
    res("vultr_instance", "this", {
      label: name, hostname: name, plan: machine.type, region: w.region,
      // Debian 13 x64 (trixie).
      os_id: 2625,
      reserved_ip_id: "${vultr_reserved_ip.this.id}", firewall_group_id: "${vultr_firewall_group.this.id}",
      user_data: userData, enable_ipv6: false, backups: "disabled", activation_email: false,
    });
  } else {
    res("digitalocean_reserved_ip", "this", { region: w.region });
    if (w.telemetry) {
      // The metrics and Grafana's data: kept when the machine is replaced. It grows in place; it cannot shrink.
      res("digitalocean_volume", "telemetry", {
        name: volumeName(w), region: w.region, size: w.telemetry.disk, initial_filesystem_type: "ext4",
        description: `Metrics of the clusters, kept by witness ${w.name}`,
      });
    }
    // No tags: the firewall finds the machine by its id, and a tag would need tag: create and outlive the witness.
    res("digitalocean_droplet", "this", {
      name, image: "debian-13-x64", size: machine.type, region: w.region, user_data: userData, ipv6: false,
      ...(w.telemetry ? { volume_ids: ["${digitalocean_volume.telemetry.id}"] } : {}),
    });
    res("digitalocean_reserved_ip_assignment", "this", { ip_address: "${digitalocean_reserved_ip.this.ip_address}", droplet_id: "${digitalocean_droplet.this.id}" });
    res("digitalocean_firewall", "this", {
      name, droplet_ids: ["${digitalocean_droplet.this.id}"],
      inbound_rule: ports.map((p) => ({ protocol: p.proto, port_range: p.port, source_addresses: EVERYWHERE })),
      // DigitalOcean blocks what a firewall does not allow, outbound too: updates, Bun, SMTP and ntfy go out.
      outbound_rule: [
        { protocol: "tcp", port_range: "1-65535", destination_addresses: EVERYWHERE },
        { protocol: "udp", port_range: "1-65535", destination_addresses: EVERYWHERE },
        { protocol: "icmp", destination_addresses: EVERYWHERE },
      ],
    });
  }

  const providers: Record<Witness["provider"], Obj> = {
    hetzner: { hcloud: { source: "hetznercloud/hcloud", version: "~> 1.70" } },
    vultr: { vultr: { source: "vultr/vultr", version: "~> 2.34" } },
    digitalocean: { digitalocean: { source: "digitalocean/digitalocean", version: "~> 2.109" } },
  };
  return {
    "//": `Generated by stardust from the spec of witness '${w.name}'. Do not edit; change the spec instead.`,
    terraform: {
      required_version: ">= 1.8.0",
      required_providers: { tls: { source: "hashicorp/tls", version: "~> 4.0" }, ...providers[w.provider] },
    },
    variable: {
      // The server's settings (spec.ts witnessSettings), from the environment of whoever runs stardust.
      settings: { type: "string", sensitive: true, default: "" },
    },
    resource,
    output: {
      url: { value: `https://${address}` },
      ca: { value: "${tls_self_signed_cert.this.cert_pem}" },
    },
  };
}

/** Machine, address and the volume of telemetry per month, in the provider's currency. */
export function witnessCost(w: Witness): { monthly: number; currency: string; lines: string[] } {
  const m = WITNESS_MACHINES[w.provider];
  const { currency, label } = CATALOG.providers[w.provider];
  const machine = w.telemetry ? TELEMETRY_MACHINE : m;
  const volume = w.telemetry ? w.telemetry.disk * TELEMETRY_MACHINE.volumeGiB : 0;
  return {
    monthly: machine.monthly + m.ipMonthly + volume,
    currency,
    lines: [
      `${label} ${machine.type}: ${machine.monthly.toFixed(2)} ${currency}`,
      `${m.ipNote}: ${m.ipMonthly.toFixed(2)} ${currency}`,
      ...(w.telemetry ? [`volume of ${w.telemetry.disk} GiB for the metrics: ${volume.toFixed(2)} ${currency}`] : []),
    ],
  };
}
