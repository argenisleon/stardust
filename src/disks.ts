/**
 * The disks a provider gives the volumes of a cluster (storage.ts), by region. It imports nothing, so
 * the spec, the cost and the driver all read the same table.
 *
 * Vultr, measured on 2026-12-07 against its API: NVMe disks ("high_perf") exist only in some regions,
 * from 1 GB, at 0.10 USD per GB; elsewhere there are only HDD disks ("storage_opt"), of 40 GB or more.
 * The price of HDD is its list price, not measured.
 */
export interface Disk {
  /** The disk_type of the Vultr driver; DigitalOcean has a single kind. */
  type?: "nvme" | "hdd";
  minGib: number;
  monthlyPerGib: number;
}

/** Of the regions of the catalog, the ones whose /v2/regions lists block_storage_high_perf. */
const VULTR_NVME_REGIONS = ["ewr", "ams"];

/** The disks of a provider in a region, or undefined where stardust installs no volumes yet. */
export function diskOf(provider: string, region: string): Disk | undefined {
  if (provider === "digitalocean") return { minGib: 1, monthlyPerGib: 0.1 };
  // Balanced persistent disks, which every machine type of the catalog takes; list price in us-central1.
  if (provider === "gcp") return { minGib: 10, monthlyPerGib: 0.1 };
  // gp3 EBS disks, from 1 GiB; list price in us-east-1, with its free 3,000 IOPS and 125 MB/s.
  if (provider === "aws") return { minGib: 1, monthlyPerGib: 0.08 };
  if (provider !== "vultr") return undefined;
  return VULTR_NVME_REGIONS.includes(region) ? { type: "nvme", minGib: 1, monthlyPerGib: 0.1 } : { type: "hdd", minGib: 40, monthlyPerGib: 0.025 };
}
