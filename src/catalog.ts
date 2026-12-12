import type { Provider, Size } from "./spec.js";

export interface InstanceType {
  /** Identifier the provider's API expects. */
  type: string;
  vcpu: number;
  ramGb: number;
  diskGb: number;
  monthly: number;
}

export interface ProviderInfo {
  label: string;
  currency: "USD" | "EUR";
  sizes: Record<Size, InstanceType>;
  loadBalancer: { type?: string; monthly: number };
  /** Price of restricting who reaches the API load balancer, where it is billed apart. */
  apiFilter?: { monthlyPolicy: number; monthlyRule: number };
  /** Regions known to work; others are passed through with a warning. */
  regions: string[];
  /** Regions billed above list price, as a multiplier. */
  regionPriceFactor?: Record<string, number>;
  /** Regions where the provider offers no load balancer. */
  noLoadBalancerRegions?: string[];
  /** Disk Talos installs to. */
  installDisk: string;
  /** Environment variables the OpenTofu provider reads its credentials from. */
  credentialEnv: string[];
  /**
   * How nodes reach each other. "mesh": over public addresses, encrypted with
   * WireGuard (Talos KubeSpan). "private": over the provider's private network,
   * for clouds where the public address is not on the machine itself.
   */
  network: "mesh" | "private";
  /** Billed per node on top of the machine. */
  perNode?: { item: string; monthly: number }[];
  /**
   * How far a machine can be resized down. "any": the disk is separate and
   * does not change with the size. "creationSize": a resize changes only CPU
   * and RAM, so a machine can go back down to the size it was created with,
   * not below (its disk would not fit). "never": the provider only resizes up.
   */
  downsize: "any" | "creationSize" | "never";
}

/**
 * Add-ons installed in every cluster at bootstrap, pinned to a release.
 * metrics-server feeds CPU and memory usage to the Horizontal Pod Autoscaler; it needs kubelet serving certificates, which the approver signs.
 */
export const ADDONS = {
  kubeletServingCertApprover: "https://raw.githubusercontent.com/alex1989hu/kubelet-serving-cert-approver/v0.12.1/deploy/standalone-install.yaml",
  metricsServer: "https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.9.1/components.yaml",
};

/**
 * Deployments those manifests create, as namespace/name. They run a single
 * replica, and a short pause in them does not take user workloads offline.
 */
// The deployer of the apps too: a pause in it only delays the next image (seen on Google Cloud on 2026-12-07,
// where it stopped every rollout of a cluster with apps).
export const ADDON_DEPLOYMENTS = ["kubelet-serving-cert-approver/kubelet-serving-cert-approver", "kube-system/metrics-server", "stardust-apps/stardust-deployer"];

/** Namespaces of the databases operator and what it needs: a pause there does not take applications offline. */
export const ADDON_NAMESPACES = ["cert-manager", "cnpg-system", "stardust-storage"];

/** Time for a load balancer to stop using the nodes taken out of it. */
export const DETACH_SECONDS = 30;

/**
 * The zone of a Google Cloud region when the spec names none: its first one. Not always "-a": us-east1 and
 * europe-west1 have no zone a, and a cluster there failed to deploy (seen on 2026-12-07).
 */
const GCP_FIRST_ZONE: Record<string, string> = { "us-east1": "b", "europe-west1": "b" };
export const gcpZone = (region: string, zone?: string): string => zone ?? `${region}-${GCP_FIRST_ZONE[region] ?? "a"}`;

/**
 * Whether the agent image (AUTOSCALER.agentImage) was built from code that knows AWS. The autoscaler parses and
 * compiles the spec inside the cluster, so with an older image it cannot read a spec on AWS. Set it to true in the
 * same change that bumps the image to one built after AWS was added.
 */
export const AGENT_KNOWS_AWS = false;

/** The availability zone of an AWS cluster when the spec names none: the region's "a", which every region of the catalog has. */
export const awsZone = (region: string, zone?: string): string => zone ?? `${region}a`;

/**
 * Neutral sizes mapped to each provider. Prices are list prices used for
 * estimates only; the provider's invoice is the source of truth.
 */
export const CATALOG: { asOf: string; talosVersion: string; providers: Record<Provider, ProviderInfo> } = {
  asOf: "2026-12",
  talosVersion: "v1.14.7",
  providers: {
    hetzner: {
      label: "Hetzner Cloud",
      currency: "EUR",
      sizes: {
        small: { type: "cx23", vcpu: 2, ramGb: 4, diskGb: 40, monthly: 5.99 },
        medium: { type: "cx33", vcpu: 4, ramGb: 8, diskGb: 80, monthly: 8.99 },
        large: { type: "cx43", vcpu: 8, ramGb: 16, diskGb: 160, monthly: 16.49 },
      },
      loadBalancer: { type: "lb11", monthly: 7.49 },
      regions: ["nbg1", "hel1", "fsn1"],
      installDisk: "/dev/sda",
      credentialEnv: ["HCLOUD_TOKEN"],
      downsize: "creationSize",
      network: "mesh",
    },
    vultr: {
      label: "Vultr",
      currency: "USD",
      sizes: {
        small: { type: "vc2-2c-4gb", vcpu: 2, ramGb: 4, diskGb: 80, monthly: 20 },
        medium: { type: "vc2-4c-8gb", vcpu: 4, ramGb: 8, diskGb: 160, monthly: 40 },
        large: { type: "vc2-6c-16gb", vcpu: 6, ramGb: 16, diskGb: 320, monthly: 80 },
      },
      loadBalancer: { monthly: 10 },
      regions: ["ewr", "mia", "sao", "scl", "mex", "fra", "ams"],
      regionPriceFactor: { sao: 1.5 },
      noLoadBalancerRegions: ["sao"],
      installDisk: "/dev/vda",
      credentialEnv: ["VULTR_API_KEY"],
      downsize: "never",
      network: "mesh",
    },
    digitalocean: {
      label: "DigitalOcean",
      currency: "USD",
      sizes: {
        small: { type: "s-2vcpu-4gb", vcpu: 2, ramGb: 4, diskGb: 80, monthly: 24 },
        medium: { type: "s-4vcpu-8gb", vcpu: 4, ramGb: 8, diskGb: 160, monthly: 48 },
        large: { type: "s-8vcpu-16gb", vcpu: 8, ramGb: 16, diskGb: 320, monthly: 96 },
      },
      loadBalancer: { monthly: 12 },
      regions: ["nyc3", "sfo3", "fra1", "ams3", "sgp1", "lon1", "tor1"],
      installDisk: "/dev/vda",
      credentialEnv: ["DIGITALOCEAN_TOKEN"],
      downsize: "creationSize",
      network: "mesh",
    },
    gcp: {
      label: "Google Cloud",
      currency: "USD",
      // E2 custom machine types: no predefined E2 type has these shapes.
      sizes: {
        small: { type: "e2-custom-2-4096", vcpu: 2, ramGb: 4, diskGb: 50, monthly: 42.4 },
        medium: { type: "e2-custom-4-8192", vcpu: 4, ramGb: 8, diskGb: 50, monthly: 84.8 },
        large: { type: "e2-custom-8-16384", vcpu: 8, ramGb: 16, diskGb: 50, monthly: 169.6 },
      },
      loadBalancer: { monthly: 18.25 },
      // Cloud Armor, in front of the API load balancer.
      apiFilter: { monthlyPolicy: 5, monthlyRule: 1 },
      regions: ["us-central1", "us-east1", "europe-west1", "europe-west3", "southamerica-east1"],
      regionPriceFactor: { "europe-west1": 1.1, "europe-west3": 1.29, "southamerica-east1": 1.59 },
      installDisk: "/dev/sda",
      credentialEnv: ["GOOGLE_CREDENTIALS", "GOOGLE_PROJECT"],
      downsize: "any",
      network: "private",
      perNode: [{ item: "public IPv4 address", monthly: 3.65 }, { item: "50 GB disk", monthly: 5 }],
    },
    aws: {
      label: "AWS",
      currency: "USD",
      // C6a: AMD, not burstable, and the only family with exactly these shapes. On demand in us-east-1, 730 hours, from
      // AWS's public price list on 2026-12-11 (0.0765, 0.153 and 0.306 USD an hour).
      // Talos does not run on T2 (its guide asks for T3 or newer).
      sizes: {
        small: { type: "c6a.large", vcpu: 2, ramGb: 4, diskGb: 50, monthly: 55.84 },
        medium: { type: "c6a.xlarge", vcpu: 4, ramGb: 8, diskGb: 50, monthly: 111.69 },
        large: { type: "c6a.2xlarge", vcpu: 8, ramGb: 16, diskGb: 50, monthly: 223.38 },
      },
      // A Network Load Balancer by the hour, and the fixed address it gets; traffic (LCUs) is billed apart.
      loadBalancer: { monthly: 20.08 },
      // Regions with an official Talos image (the cloud-images.json of each release). The factors are C6a's price in
      // each region over us-east-1, from the same price list; us-east-2 and us-west-2 cost the same.
      regions: ["us-east-1", "us-east-2", "us-west-2", "ca-central-1", "eu-west-1", "eu-central-1", "sa-east-1"],
      regionPriceFactor: { "ca-central-1": 1.094, "eu-west-1": 1.073, "eu-central-1": 1.141, "sa-east-1": 1.541 },
      // The official image is a disk already installed; this is the disk the Talos guide for AWS names.
      installDisk: "/dev/xvda",
      credentialEnv: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
      downsize: "any",
      // The public address of an instance is not on the machine (AWS translates it), as on Google Cloud.
      network: "private",
      perNode: [{ item: "public IPv4 address", monthly: 3.65 }, { item: "50 GB gp3 disk", monthly: 4 }],
    },
  },
};

/**
 * What happens when machines of this provider go from `from` down to `to`:
 * an error when the provider cannot do it, otherwise a warning (or nothing).
 */
export function downsizeCheck(provider: Provider, from: Size, to: Size): { error?: string; warning?: string } {
  const label = CATALOG.providers[provider].label;
  switch (CATALOG.providers[provider].downsize) {
    case "any":
      return {};
    case "never":
      return { error: `${label} cannot resize a machine down (${from} → ${to}): it only resizes up. Add a pool of the smaller size, move the workloads to it, then remove the old pool.` };
    case "creationSize":
      return { warning: `${label} resizes only CPU and RAM, so a machine can go back down to the size it was created with, not below: its disk would not fit. Machines created as ${from}, and those resized up before stardust kept the disk, cannot go down to ${to}; ${label} will reject them.` };
  }
}

export function instanceFor(provider: Provider, size: Size): InstanceType {
  return CATALOG.providers[provider].sizes[size];
}

/** Monthly list price of one machine of this size in this region. */
export function nodeMonthly(provider: Provider, size: Size, region: string): number {
  const info = CATALOG.providers[provider];
  return Math.round(info.sizes[size].monthly * (info.regionPriceFactor?.[region] ?? 1) * 100) / 100;
}

/** What each node costs besides the machine (address, disk), where those are billed apart. */
export function nodeExtrasMonthly(provider: Provider): number {
  return (CATALOG.providers[provider].perNode ?? []).reduce((sum, e) => sum + e.monthly, 0);
}

/** Google allows this many address ranges in one rule of an access policy. */
export const ARMOR_RANGES_PER_RULE = 10;
