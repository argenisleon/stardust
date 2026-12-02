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
  /** Regions known to work; others are passed through with a warning. */
  regions: string[];
  /** Regions billed above list price, as a multiplier. */
  regionPriceFactor?: Record<string, number>;
  /** Regions where the provider offers no load balancer. */
  noLoadBalancerRegions?: string[];
  /** Disk Talos installs to. */
  installDisk: string;
  /** Environment variable the OpenTofu provider reads its token from. */
  tokenEnv: string;
}

/**
 * Add-ons installed in every cluster at bootstrap, pinned to a release.
 * metrics-server feeds CPU and memory usage to the Horizontal and Vertical Pod
 * Autoscalers; it needs kubelet serving certificates, which the approver signs.
 */
export const ADDONS = {
  kubeletServingCertApprover: "https://raw.githubusercontent.com/alex1989hu/kubelet-serving-cert-approver/v0.12.1/deploy/standalone-install.yaml",
  metricsServer: "https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.9.1/components.yaml",
};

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
      tokenEnv: "HCLOUD_TOKEN",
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
      tokenEnv: "VULTR_API_KEY",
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
      tokenEnv: "DIGITALOCEAN_TOKEN",
    },
  },
};

export function instanceFor(provider: Provider, size: Size): InstanceType {
  return CATALOG.providers[provider].sizes[size];
}

/** Monthly list price of one node of this size in this region. */
export function nodeMonthly(provider: Provider, size: Size, region: string): number {
  const info = CATALOG.providers[provider];
  return Math.round(info.sizes[size].monthly * (info.regionPriceFactor?.[region] ?? 1) * 100) / 100;
}
