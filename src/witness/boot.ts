import { gzipSync } from "node:zlib";
import { serverSource } from "./server.js";
import type { Witness } from "./spec.js";
import { telemetryFiles } from "./telemetry.js";

/**
 * What the machine of the witness does on its first boot, the same on every provider: told by cloud-init
 * where the image has it, and by a startup script on Google Cloud, whose Debian images do not.
 */

/** Bun on the witness: a release, checked against its published digest. */
export const WITNESS_BUN = {
  version: "1.4.5",
  url: "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64-baseline.zip",
  sha256: "dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463",
  folder: "bun-linux-x64-baseline",
};

const b64 = (s: string) => Buffer.from(s).toString("base64");

/**
 * Files this big go gzipped: DigitalOcean and Vultr take at most 64 KiB of user data, and the server
 * and the dashboard alone came near it (about 60 KiB with the logs).
 */
const GZIP_OVER = 4096;
const literal = (path: string, content: string, mode: string): BootFile =>
  content.length > GZIP_OVER ? [path, gzipSync(content, { level: 9 }).toString("base64"), mode, true] : [path, b64(content), mode];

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

/** What the machine does on its first boot, apart from how it is told: packages, files and commands, in order. */
interface Boot {
  packages: string[];
  /** Path, content in base64 (or an OpenTofu expression that gives it), and mode. */
  files: BootFile[];
  commands: string[][];
}
type BootFile = [path: string, content: string, mode: string, gzipped?: boolean];

/**
 * Security updates on their own, Bun, the server, its settings and certificate, and the service;
 * PowerDNS when the witness answers a zone; VictoriaMetrics and Grafana when it keeps telemetry. The
 * settings and the key come from OpenTofu (the variable and the tls provider), so they are not in the
 * generated file.
 */
function boot(w?: Witness): Boot {
  const dns = w?.dns;
  const telemetry = w?.telemetry ? telemetryFiles(w) : [];
  const install = [
    `curl -fsSL --retry 5 -o /tmp/bun.zip ${WITNESS_BUN.url}`,
    `echo '${WITNESS_BUN.sha256}  /tmp/bun.zip' | sha256sum -c -`,
    "unzip -o -q /tmp/bun.zip -d /tmp",
    `install -m 0755 /tmp/${WITNESS_BUN.folder}/bun /usr/local/bin/bun`,
  ].join(" && ");
  const files: BootFile[] = [
    literal("/opt/stardust-witness/server.js", serverSource(), "0644"),
    ["/etc/stardust-witness/env", "${base64encode(var.settings)}", "0600"],
    ["/etc/stardust-witness/tls.crt", "${base64encode(tls_self_signed_cert.this.cert_pem)}", "0600"],
    ["/etc/stardust-witness/tls.key", "${base64encode(tls_private_key.this.private_key_pem)}", "0600"],
    literal("/etc/systemd/system/stardust-witness.service", UNIT, "0644"),
  ];
  if (dns) files.push(literal("/opt/stardust-witness/dns-setup.sh", dnsSetup(dns), "0700"));
  for (const [p, content, mode] of telemetry) files.push(literal(p, content, mode));
  return {
    packages: ["curl", "unzip", "unattended-upgrades", ...(dns ? ["pdns-server", "pdns-backend-lmdb"] : [])],
    files,
    commands: [
      ["sh", "-c", install],
      ["sh", "-c", hostFirewall(!!dns)],
      ...(dns ? [["sh", "/opt/stardust-witness/dns-setup.sh"]] : []),
      ...(telemetry.length ? [["sh", "/opt/stardust-witness/telemetry-setup.sh"]] : []),
      ["systemctl", "daemon-reload"],
      ["systemctl", "enable", "--now", "stardust-witness"],
    ],
  };
}

/**
 * Opens the witness's ports in the machine's own firewall when it has one on: Vultr's Debian
 * image comes with UFW active and only SSH allowed, so the server answered no one (seen on
 * 2026-12-08). The provider's firewall still decides who reaches them.
 */
export function hostFirewall(dns: boolean): string {
  const allow = ["ufw allow 443/tcp", ...(dns ? ["ufw allow 53/tcp", "ufw allow 53/udp"] : [])].join(" && ");
  return `if command -v ufw >/dev/null 2>&1 && ufw status | grep -q 'Status: active'; then ${allow}; fi`;
}

/** The boot as cloud-init's cloud-config, which Hetzner, Vultr and DigitalOcean run from the user data. */
export function cloudInit(w?: Witness): string {
  const b = boot(w);
  const file = ([path, content, mode, gz]: BootFile) => `- path: ${path}\n  permissions: "${mode}"\n  encoding: ${gz ? "gz+b64" : "b64"}\n  content: ${content}`;
  const arg = (a: string) => (/[\s'",]/.test(a) ? JSON.stringify(a) : a);
  return [
    "#cloud-config",
    "package_update: true",
    "package_upgrade: true",
    `packages: [${b.packages.join(", ")}]`,
    "write_files:",
    ...b.files.map(file),
    "runcmd:",
    ...b.commands.map((c) => `- [${c.map(arg).join(", ")}]`),
    "",
  ].join("\n");
}

const shQuote = (a: string) => (/^[\w./=:-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);

/** Where the startup script leaves its mark once the boot is done, so a restart does not run it again. */
const BOOT_DONE = "/var/lib/stardust-witness-boot.done";

/** The boot itself, as a shell script: the files first, as cloud-init writes them, then the packages and the commands. */
function bootScript(b: Boot): string {
  const dirs = [...new Set(b.files.map(([p]) => p.slice(0, p.lastIndexOf("/"))))];
  const file = ([path, content, mode, gz]: BootFile) => `base64 -d ${gz ? "| gunzip " : ""}> ${path} <<'STARDUST_FILE'\n${content}\nSTARDUST_FILE\nchmod ${mode} ${path}`;
  return [
    "#!/bin/sh",
    "set -eu",
    `mkdir -p ${dirs.join(" ")}`,
    // Each file is written readable by root alone, then given its mode: the settings and the key never are by others.
    "umask 077",
    ...b.files.map(file),
    "umask 022",
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update",
    "apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade",
    `apt-get install -y ${b.packages.join(" ")}`,
    ...b.commands.map((c) => c.map(shQuote).join(" ")),
    `touch ${BOOT_DONE}`,
  ].join("\n");
}

/**
 * The boot as a startup script, for Google Cloud: its Debian images have no cloud-init (Google's guest
 * agent runs the startup-script of the metadata instead), so this does what the cloud-config does on the
 * other providers, once. It runs at every boot, and starts the boot again until it is done. The boot runs
 * as a unit of its own, so it goes on if the upgrade restarts the guest agent that runs this script.
 */
export function startupScript(w: Witness): string {
  return [
    "#!/bin/sh",
    "# stardust witness: what cloud-init does on the other providers (witness/boot.ts).",
    "set -eu",
    `[ -e ${BOOT_DONE} ] && exit 0`,
    "mkdir -p /opt/stardust-witness",
    // The boot holds the settings and the key: root alone reads it.
    "umask 077",
    "cat > /opt/stardust-witness/boot.sh <<'STARDUST_BOOT'",
    bootScript(boot(w)),
    "STARDUST_BOOT",
    "systemd-run --unit=stardust-witness-boot --collect sh /opt/stardust-witness/boot.sh",
    "",
  ].join("\n");
}
