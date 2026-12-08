import type { Cache } from "./spec.js";

/**
 * The registry of a cache: a machine of its own that keeps a copy of the
 * container images the clusters pull (docs/cache.md). One registry process per
 * registry mirrored, because a pull-through registry follows a single one;
 * each fetches an image the first time it is asked for and keeps it on a
 * volume, which stays when the machine is replaced.
 *
 * The nodes ask it first and fall back to the registry itself when it does not
 * answer or does not have the image, so the cache is never needed to deploy.
 * It mirrors without credentials: a private image is never kept in it, and the
 * nodes pull it from its registry with their own.
 */

type Obj = Record<string, unknown>;

/** The Distribution registry: a release, checked against its published digest. */
const REGISTRY = {
  version: "3.1.3",
  url: "https://github.com/distribution/distribution/releases/download/v3.1.3/registry_3.1.3_linux_amd64.tar.gz",
  sha256: "f5aab6783c3cadcb8b9631a21455d7fd5c51cc19beccdac810231c39cc6c12be",
  user: "stardust",
  /** Where the volume is mounted. */
  data: "/var/lib/stardust-cache",
  etc: "/etc/stardust-cache",
};

/** The registries the images of a cluster come from, the address each is fetched from, and the port of its mirror. */
export const MIRRORS: { host: string; remote: string; port: number }[] = [
  { host: "docker.io", remote: "https://registry-1.docker.io", port: 5001 },
  { host: "ghcr.io", remote: "https://ghcr.io", port: 5002 },
  { host: "registry.k8s.io", remote: "https://registry.k8s.io", port: 5003 },
  { host: "quay.io", remote: "https://quay.io", port: 5004 },
];

/** The smallest machine: four small processes that copy files. Its volume, per GiB a month. */
export const REGISTRY_MACHINE = { type: "s-1vcpu-1gb", monthly: 6, volumeGiB: 0.1 };

const b64 = (s: string) => Buffer.from(s).toString("base64");
const idOf = (host: string) => host.replace(/[^a-z0-9]/g, "-");
const volumeName = (c: Cache): string => `stardust-cache-${c.name}`;

/** The configuration of the mirror of one registry. `ttl: 0` keeps what it fetched for as long as the cache exists. */
export const registryConfig = (m: (typeof MIRRORS)[number]): string => `version: 0.1
log:
  level: info
storage:
  filesystem:
    rootdirectory: ${REGISTRY.data}/${idOf(m.host)}
http:
  addr: ":${m.port}"
  tls:
    certificate: ${REGISTRY.etc}/tls.crt
    key: ${REGISTRY.etc}/tls.key
auth:
  htpasswd:
    realm: stardust-cache
    path: ${REGISTRY.etc}/htpasswd
proxy:
  remoteurl: ${m.remote}
  ttl: 0
`;

/** One service per mirror: `stardust-registry@docker-io` reads docker-io.yml. It runs as a user that owns only the volume. */
const UNIT = `[Unit]
Description=stardust cache: mirror of %i
After=network-online.target
Wants=network-online.target
RequiresMountsFor=${REGISTRY.data}

[Service]
ExecStart=/usr/local/bin/registry serve ${REGISTRY.etc}/%i.yml
User=stardust-cache
Group=stardust-cache
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=${REGISTRY.data}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`;

/** How full the volume may get before the mirrors stop answering. */
const FULL_PERCENT = 90;

/**
 * Keeps a full volume from breaking pulls. Seen on 2026-12-08: without room,
 * the registry sends a layer cut short, the node refuses it for its digest and
 * asks the registry again, never the registry of origin. So every minute this
 * stops the mirrors while the volume is over ${FULL_PERCENT}% full: a closed port is
 * refused at once and the node pulls from the registry itself. It also grows
 * the filesystem to the volume, so a bigger \`disk\` in the spec brings them back.
 */
const GUARD = `#!/bin/sh
set -u
device=$(findmnt -n -o SOURCE ${REGISTRY.data}) || exit 0
resize2fs "$device" >/dev/null 2>&1 || true
used=$(df --output=pcent ${REGISTRY.data} | tail -1 | tr -dc 0-9)
for mirror in ${MIRRORS.map((m) => idOf(m.host)).join(" ")}; do
  if [ "\${used:-0}" -ge ${FULL_PERCENT} ]; then systemctl stop "stardust-registry@$mirror"; else systemctl start "stardust-registry@$mirror"; fi
done
`;

const GUARD_UNIT = `[Unit]
Description=stardust cache: stop the mirrors while their volume is full
RequiresMountsFor=${REGISTRY.data}

[Service]
Type=oneshot
ExecStart=/opt/stardust-cache/guard.sh
`;

const GUARD_TIMER = `[Unit]
Description=stardust cache: watch the volume every minute

[Timer]
OnBootSec=15s
OnUnitActiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
`;

/** What the machine does on its first boot, after the packages: the volume, the registry and its services. */
function setup(c: Cache): string {
  const device = `/dev/disk/by-id/scsi-0DO_Volume_${volumeName(c)}`;
  return `#!/bin/sh
set -eu
id stardust-cache >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin stardust-cache
mkdir -p ${REGISTRY.data}
grep -q ' ${REGISTRY.data} ' /etc/fstab || echo '${device} ${REGISTRY.data} ext4 defaults,nofail,discard,noatime 0 2' >> /etc/fstab
mountpoint -q ${REGISTRY.data} || mount ${REGISTRY.data}
${MIRRORS.map((m) => `mkdir -p ${REGISTRY.data}/${idOf(m.host)}`).join("\n")}
chown -R stardust-cache:stardust-cache ${REGISTRY.data}
chown root:stardust-cache ${REGISTRY.etc}/tls.key ${REGISTRY.etc}/htpasswd
chmod 0640 ${REGISTRY.etc}/tls.key ${REGISTRY.etc}/htpasswd
curl -fsSL --retry 5 -o /tmp/registry.tgz ${REGISTRY.url}
echo '${REGISTRY.sha256}  /tmp/registry.tgz' | sha256sum -c -
tar -xzf /tmp/registry.tgz -C /tmp registry
install -m 0755 /tmp/registry /usr/local/bin/registry
systemctl daemon-reload
# The guard starts the mirrors, now and after every boot, and only while the volume has room.
systemctl enable --now stardust-cache-guard.timer
systemctl start stardust-cache-guard.service
`;
}

/** The cloud-init of the machine. The certificate, its key and the password come from OpenTofu, so they are not in the generated file. */
function registryCloudInit(c: Cache): string {
  const file = (path: string, content: string, mode = "0644") => `- path: ${path}\n  permissions: "${mode}"\n  encoding: b64\n  content: ${content}`;
  return [
    "#cloud-config",
    "package_update: true",
    "package_upgrade: true",
    "packages: [curl, unattended-upgrades]",
    "write_files:",
    ...MIRRORS.map((m) => file(`${REGISTRY.etc}/${idOf(m.host)}.yml`, b64(registryConfig(m)))),
    file(`${REGISTRY.etc}/tls.crt`, "${base64encode(tls_self_signed_cert.registry.cert_pem)}"),
    file(`${REGISTRY.etc}/tls.key`, "${base64encode(tls_private_key.registry.private_key_pem)}", "0600"),
    // The registry only reads bcrypt.
    file(`${REGISTRY.etc}/htpasswd`, `\${base64encode("${REGISTRY.user}:\${random_password.registry.bcrypt_hash}\\n")}`, "0600"),
    file("/etc/systemd/system/stardust-registry@.service", b64(UNIT)),
    file("/opt/stardust-cache/guard.sh", b64(GUARD), "0700"),
    file("/etc/systemd/system/stardust-cache-guard.service", b64(GUARD_UNIT)),
    file("/etc/systemd/system/stardust-cache-guard.timer", b64(GUARD_TIMER)),
    file("/opt/stardust-cache/setup.sh", b64(setup(c)), "0700"),
    "runcmd:",
    "- [sh, /opt/stardust-cache/setup.sh]",
    "",
  ].join("\n");
}

const EVERYWHERE = ["0.0.0.0/0", "::/0"];
const ADDRESS = "${digitalocean_reserved_ip.registry.ip_address}";

/**
 * The registry as OpenTofu resources: a machine that only answers on the ports
 * of its mirrors, a fixed address, a certificate for that address made here
 * and a password. Changing its setup replaces the machine; the address, the
 * certificate, the password and the volume stay, so the clusters need no change.
 */
export function registryResources(c: Cache): { resource: Record<string, Record<string, Obj>>; output: Obj; providers: Obj } {
  const registry = c.registry!;
  const name = `stardust-cache-${c.name}`;
  const region = c.regions[0]!;
  const ports = `${MIRRORS[0]!.port}-${MIRRORS.at(-1)!.port}`;
  return {
    providers: { tls: { source: "hashicorp/tls", version: "~> 4.0" }, random: { source: "hashicorp/random", version: "~> 3.6" } },
    resource: {
      tls_private_key: { registry: { algorithm: "ECDSA", ecdsa_curve: "P256" } },
      tls_self_signed_cert: {
        registry: {
          private_key_pem: "${tls_private_key.registry.private_key_pem}",
          subject: [{ common_name: name }],
          ip_addresses: [ADDRESS],
          validity_period_hours: 10 * 365 * 24,
          // Its own authority: the nodes are given this certificate as the one to trust.
          is_ca_certificate: true,
          allowed_uses: ["digital_signature", "key_encipherment", "server_auth", "cert_signing"],
        },
      },
      // Anyone could reach the ports: without it the cache would fetch and serve any public image to anybody.
      random_password: { registry: { length: 32, special: false } },
      digitalocean_reserved_ip: { registry: { region } },
      digitalocean_volume: {
        registry: { name: volumeName(c), region, size: registry.disk, initial_filesystem_type: "ext4", description: `Container images kept by cache ${c.name}` },
      },
      digitalocean_droplet: {
        registry: { name, image: "debian-13-x64", size: REGISTRY_MACHINE.type, region, user_data: registryCloudInit(c), ipv6: false, volume_ids: ["${digitalocean_volume.registry.id}"] },
      },
      digitalocean_reserved_ip_assignment: { registry: { ip_address: ADDRESS, droplet_id: "${digitalocean_droplet.registry.id}" } },
      digitalocean_firewall: {
        registry: {
          name, droplet_ids: ["${digitalocean_droplet.registry.id}"],
          inbound_rule: [{ protocol: "tcp", port_range: ports, source_addresses: EVERYWHERE }],
          // DigitalOcean blocks what a firewall does not allow, outbound too: updates and the registries go out.
          outbound_rule: [
            { protocol: "tcp", port_range: "1-65535", destination_addresses: EVERYWHERE },
            { protocol: "udp", port_range: "1-65535", destination_addresses: EVERYWHERE },
            { protocol: "icmp", destination_addresses: EVERYWHERE },
          ],
        },
      },
    },
    output: {
      registry: {
        sensitive: true,
        value: { address: ADDRESS, ca: "${tls_self_signed_cert.registry.cert_pem}", username: REGISTRY.user, password: "${random_password.registry.result}" },
      },
    },
  };
}

/** What the clusters need to pull through the registry: read from the outputs of the cache. */
export interface Mirror {
  address: string;
  /** The certificate of the registry, PEM: the only one the nodes trust for it. */
  ca: string;
  username: string;
  password: string;
}

/**
 * The Talos machine configuration that makes a node pull through the mirrors,
 * falling back to each registry itself. In the format the nodes of stardust are
 * configured with (compile.ts): newer Talos versions still read it.
 */
export function mirrorPatch(m: Mirror): Obj {
  const endpoint = (port: number) => `${m.address}:${port}`;
  return {
    machine: {
      registries: {
        mirrors: Object.fromEntries(MIRRORS.map((r) => [r.host, { endpoints: [`https://${endpoint(r.port)}`] }])),
        config: Object.fromEntries(MIRRORS.map((r) => [endpoint(r.port), { tls: { ca: b64(m.ca) }, auth: { username: m.username, password: m.password } }])),
      },
    },
  };
}
