import { gcpZone } from "../catalog.js";
import { cloudInit, startupScript } from "./boot.js";
import { GCP_BOOT_DISK, TELEMETRY_MACHINES, telemetryDisk, WITNESS_MACHINES, type Witness } from "./spec.js";
import { GCP_DEVICE_NAME, volumeName } from "./telemetry.js";

/**
 * The machine of the witness on each provider (compile.ts): its fixed address, a firewall that lets in
 * only its ports, and with telemetry a volume of its own, kept when the machine is replaced. A volume
 * grows in place and cannot shrink: shrinking it would replace it, and apply refuses that (apply-guards.ts).
 */

type Obj = Record<string, unknown>;
type Res = (type: string, name: string, body: Obj) => void;
interface Port { proto: "tcp" | "udp"; port: string; note: string }

/** What every provider's machine needs: its name, its ports, and what to set it with. */
interface MachineArgs {
  w: Witness;
  name: string;
  ports: Port[];
  res: Res;
}

/** The address the clusters reach the witness at: kept when the machine is replaced, so they need no change. */
export const ADDRESS: Record<Witness["provider"], string> = {
  hetzner: "${hcloud_primary_ip.this.ip_address}",
  vultr: "${vultr_reserved_ip.this.subnet}",
  digitalocean: "${digitalocean_reserved_ip.this.ip_address}",
  gcp: "${google_compute_address.this.address}",
};

/** The settings of the OpenTofu provider, where it needs any (versions: tofu-providers.ts). Google's reads the project and the key from GOOGLE_PROJECT and GOOGLE_CREDENTIALS. */
export function providerSettings(w: Witness): Obj | undefined {
  return w.provider === "gcp" ? { google: { region: w.region, zone: gcpZone(w.region) } } : undefined;
}

/** The machine type: a bigger one with telemetry. */
const machineType = (w: Witness) => (w.telemetry ? TELEMETRY_MACHINES : WITNESS_MACHINES)[w.provider].type;

const EVERYWHERE = ["0.0.0.0/0", "::/0"];

function hetzner({ w, name, ports, res }: MachineArgs): void {
  res("hcloud_primary_ip", "this", { name, type: "ipv4", location: w.region, auto_delete: false });
  res("hcloud_firewall", "this", { name, rule: ports.map((p) => ({ direction: "in", protocol: p.proto, port: p.port, source_ips: EVERYWHERE, description: p.note })) });
  res("hcloud_server", "this", {
    name, server_type: machineType(w), image: "debian-13", location: w.region, user_data: cloudInit(w),
    firewall_ids: ["${hcloud_firewall.this.id}"],
    public_net: [{ ipv4_enabled: true, ipv4: "${hcloud_primary_ip.this.id}", ipv6_enabled: false }],
    labels: { "stardust-witness": w.name },
  });
}

function vultr({ w, name, ports, res }: MachineArgs): void {
  res("vultr_reserved_ip", "this", { label: name, region: w.region, ip_type: "v4" });
  res("vultr_firewall_group", "this", { description: name });
  for (const p of ports) {
    res("vultr_firewall_rule", p.port === "443" ? "https" : `dns_${p.proto}`, {
      firewall_group_id: "${vultr_firewall_group.this.id}", protocol: p.proto, ip_type: "v4", subnet: "0.0.0.0", subnet_size: 0, port: p.port, notes: p.note,
    });
  }
  // Vultr changes the user data of a machine in place, and cloud-init does not run again: a new boot would
  // never apply (seen on 2026-12-08). A change of it replaces the machine instead, as on the other providers.
  const userData = cloudInit(w);
  res("terraform_data", "boot", { input: userData });
  res("vultr_instance", "this", {
    label: name, hostname: name, plan: machineType(w), region: w.region,
    // Debian 13 x64 (trixie).
    os_id: 2625,
    reserved_ip_id: "${vultr_reserved_ip.this.id}", firewall_group_id: "${vultr_firewall_group.this.id}",
    user_data: userData, enable_ipv6: false, backups: "disabled", activation_email: false,
    lifecycle: { replace_triggered_by: ["terraform_data.boot"] },
  });
  if (w.telemetry) {
    // The volume points to the machine, so a new machine gets it attached, live (without a restart): it comes
    // blank, and the setup finds it as the one disk besides the system's (telemetry.ts).
    res("vultr_block_storage", "telemetry", {
      label: volumeName(w), region: w.region, size_gb: w.telemetry.disk, block_type: telemetryDisk(w).vultrType,
      attached_to_instance: "${vultr_instance.this.id}", live: true,
    });
  }
}

function digitalocean({ w, name, ports, res }: MachineArgs): void {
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
    name, image: "debian-13-x64", size: machineType(w), region: w.region, user_data: cloudInit(w), ipv6: false,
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

/**
 * Google Cloud: a network of its own, so nothing is shared with the clusters of the project and none of the
 * default network's rules (SSH from anywhere) reaches the witness. A network lets nothing in but what its
 * rules allow, and everything out. The setup goes in the startup script: Debian's images have no cloud-init.
 */
function gcp({ w, name, ports, res }: MachineArgs): void {
  const zone = gcpZone(w.region);
  res("google_compute_network", "this", { name, auto_create_subnetworks: false });
  res("google_compute_subnetwork", "this", { name, region: w.region, network: "${google_compute_network.this.id}", ip_cidr_range: "10.10.0.0/24" });
  res("google_compute_address", "this", { name, region: w.region });
  for (const p of ports) {
    const key = p.port === "443" ? "https" : `dns_${p.proto}`;
    res("google_compute_firewall", key, {
      name: `${name}-${key.replace("_", "-")}`, network: "${google_compute_network.this.id}", description: p.note,
      direction: "INGRESS", source_ranges: ["0.0.0.0/0"], allow: [{ protocol: p.proto, ports: [p.port] }],
    });
  }
  if (w.telemetry) {
    res("google_compute_disk", "telemetry", { name: volumeName(w), zone, size: w.telemetry.disk, type: "pd-balanced", labels: { "stardust-witness": w.name } });
  }
  res("google_compute_instance", "this", {
    name, zone, machine_type: machineType(w),
    boot_disk: [{ initialize_params: [{ image: "debian-cloud/debian-13", size: GCP_BOOT_DISK.gib, type: "pd-balanced" }] }],
    network_interface: [{ subnetwork: "${google_compute_subnetwork.this.id}", access_config: [{ nat_ip: "${google_compute_address.this.address}" }] }],
    // Changing it replaces the machine, as the user data does on the other providers.
    metadata_startup_script: startupScript(w),
    ...(w.telemetry ? { attached_disk: [{ source: "${google_compute_disk.telemetry.self_link}", device_name: GCP_DEVICE_NAME }] } : {}),
    labels: { "stardust-witness": w.name },
  });
}

export const MACHINES: Record<Witness["provider"], (a: MachineArgs) => void> = { hetzner, vultr, digitalocean, gcp };
