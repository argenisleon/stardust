/**
 * The OpenTofu providers stardust compiles to and the versions it pins, in one place: a cluster
 * (compile.ts), a witness (witness/compile.ts) and a cache (cache/) must not end up on different ones.
 */

export const TOFU_VERSION = ">= 1.8.0";

const PINNED = {
  talos: { source: "siderolabs/talos", version: "~> 0.12" },
  tls: { source: "hashicorp/tls", version: "~> 4.0" },
  random: { source: "hashicorp/random", version: "~> 3.6" },
  hcloud: { source: "hetznercloud/hcloud", version: "~> 1.70" },
  vultr: { source: "vultr/vultr", version: "~> 2.34" },
  digitalocean: { source: "digitalocean/digitalocean", version: "~> 2.109" },
  google: { source: "hashicorp/google", version: "~> 8.12" },
  aws: { source: "hashicorp/aws", version: "~> 6.0" },
  http: { source: "hashicorp/http", version: "~> 3.4" },
};

type Name = keyof typeof PINNED;

/** The provider that creates the machines of each cloud of a spec. */
export const CLOUD_PROVIDER = { hetzner: "hcloud", vultr: "vultr", digitalocean: "digitalocean", gcp: "google", aws: "aws" } satisfies Record<string, Name>;

/** The `required_providers` entries of these providers, in the order given. */
export function requiredProviders(...names: Name[]): Record<string, { source: string; version: string }> {
  return Object.fromEntries(names.map((n) => [n, { ...PINNED[n] }]));
}
