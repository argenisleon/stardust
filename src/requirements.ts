import { AUTOSCALER_TOKEN } from "./autoscaler.js";
import { CATALOG } from "./catalog.js";
import { CLOUDFLARE } from "./cloudflare.js";
import { compile } from "./compile.js";
import { REGISTRY_ENV } from "./registry.js";
import { PASSWORD_ENV } from "./secrets.js";
import type { Spec } from "./spec.js";
import { STORAGE } from "./storage.js";
import type { Cache } from "./cache/spec.js";
import { WITNESS_ENV, type Witness } from "./witness/spec.js";

/**
 * The credentials a spec needs to be deployed, and what each one must be
 * allowed to do. Shown before any is asked for, so the person creates each
 * token with only those permissions (docs/user-flow.md).
 */
export interface Requirement {
  /** The variable stardust reads it from. */
  name: string;
  purpose: string;
  /** "local" never leaves this machine; "cluster" is also kept inside the cluster. */
  kept: "local" | "cluster";
  /** A token, key or password, as opposed to a name or an address. */
  secret: boolean;
  /** When it may be left out. */
  optional?: string;
  /** What to allow when creating it. */
  permissions: string[];
  /** Where it is created. */
  create?: string;
  note?: string;
}

const CRUD = "create, read, update, delete";

/** The key that lets stardust create the Vultr users of a cluster and their keys (vultr-setup.ts). */
export const VULTR_SETUP = {
  env: "STARDUST_VULTR_SETUP_KEY",
  permissions: [
    "account.user: Create, List, Read, Update, Delete",
    "iam.policy: Create, List, Read, Update, Delete",
  ],
};

/**
 * The DigitalOcean token that lets stardust create the Spaces bucket of the backups and a key
 * limited to it (spaces-setup.ts). "create credentials" returns the secret of a new key.
 */
export const SPACES_SETUP = {
  env: "STARDUST_DO_SPACES_SETUP_TOKEN",
  permissions: ["spaces: read, update", "spaces_key: create, read, update, delete, create credentials"],
};

/** DigitalOcean custom scopes each OpenTofu resource needs. */
const DO_SCOPES: Record<string, string> = {
  digitalocean_droplet: `droplet: ${CRUD}`,
  digitalocean_loadbalancer: `load_balancer: ${CRUD}`,
  digitalocean_firewall: `firewall: ${CRUD}`,
  digitalocean_tag: "tag: create, read, delete",
  digitalocean_custom_image: "image: create, read, delete",
  digitalocean_ssh_key: "ssh_key: create, read, delete",
};

/** Google Cloud roles that cover each OpenTofu resource. */
const GCP_ROLES: Record<string, string> = {
  google_compute_instance: "roles/compute.instanceAdmin.v1",
  google_compute_instance_group: "roles/compute.instanceAdmin.v1",
  google_compute_firewall: "roles/compute.securityAdmin",
  // Who may reach the API load balancer (Cloud Armor).
  google_compute_security_policy: "roles/compute.securityAdmin",
  // The address each node keeps: publicIpAdmin is enough, and it is part of loadBalancerAdmin when the spec has one.
  google_compute_address: "roles/compute.publicIpAdmin",
  google_compute_global_address: "roles/compute.loadBalancerAdmin",
  google_compute_global_forwarding_rule: "roles/compute.loadBalancerAdmin",
  google_compute_backend_service: "roles/compute.loadBalancerAdmin",
  google_compute_health_check: "roles/compute.loadBalancerAdmin",
  google_compute_target_tcp_proxy: "roles/compute.loadBalancerAdmin",
};

/**
 * The IAM actions each OpenTofu resource of AWS needs to be created, changed and deleted. Written from the
 * AWS provider and the IAM reference, not measured in a real test yet (docs/aws.md).
 */
const AWS_ACTIONS: Record<string, string> = {
  aws_vpc: "ec2:CreateVpc, ec2:DeleteVpc, ec2:ModifyVpcAttribute",
  aws_internet_gateway: "ec2:CreateInternetGateway, ec2:DeleteInternetGateway, ec2:AttachInternetGateway, ec2:DetachInternetGateway",
  aws_subnet: "ec2:CreateSubnet, ec2:DeleteSubnet, ec2:ModifySubnetAttribute",
  aws_route_table: "ec2:CreateRouteTable, ec2:DeleteRouteTable",
  aws_route: "ec2:CreateRoute, ec2:DeleteRoute, ec2:ReplaceRoute",
  aws_route_table_association: "ec2:AssociateRouteTable, ec2:DisassociateRouteTable",
  // A new group comes with a rule that lets everything out, which the provider takes away.
  aws_security_group: "ec2:CreateSecurityGroup, ec2:DeleteSecurityGroup",
  aws_vpc_security_group_ingress_rule: "ec2:AuthorizeSecurityGroupIngress, ec2:RevokeSecurityGroupIngress, ec2:ModifySecurityGroupRules, ec2:UpdateSecurityGroupRuleDescriptionsIngress",
  aws_vpc_security_group_egress_rule: "ec2:AuthorizeSecurityGroupEgress, ec2:RevokeSecurityGroupEgress, ec2:UpdateSecurityGroupRuleDescriptionsEgress",
  aws_eip: "ec2:AllocateAddress, ec2:ReleaseAddress",
  aws_eip_association: "ec2:AssociateAddress, ec2:DisassociateAddress",
  // A change of size stops the machine, changes its type and starts it again.
  aws_instance: "ec2:RunInstances, ec2:TerminateInstances, ec2:StopInstances, ec2:StartInstances, ec2:ModifyInstanceAttribute",
  aws_lb: "elasticloadbalancing:CreateLoadBalancer, elasticloadbalancing:DeleteLoadBalancer, elasticloadbalancing:ModifyLoadBalancerAttributes, elasticloadbalancing:SetSecurityGroups",
  aws_lb_target_group: "elasticloadbalancing:CreateTargetGroup, elasticloadbalancing:DeleteTargetGroup, elasticloadbalancing:ModifyTargetGroup, elasticloadbalancing:ModifyTargetGroupAttributes",
  aws_lb_listener: "elasticloadbalancing:CreateListener, elasticloadbalancing:DeleteListener, elasticloadbalancing:ModifyListener",
  aws_lb_target_group_attachment: "elasticloadbalancing:RegisterTargets, elasticloadbalancing:DeregisterTargets",
};

/** What every AWS key reads and tags, besides what its resources need. */
const AWS_READS = ["ec2:Describe*", "ec2:CreateTags", "ec2:DeleteTags"];
const AWS_LB_READS = ["elasticloadbalancing:Describe*", "elasticloadbalancing:AddTags", "elasticloadbalancing:RemoveTags"];
/** The first load balancer of an account creates the role AWS uses for them. */
const AWS_LB_ROLE = "iam:CreateServiceLinkedRole (only for elasticloadbalancing.amazonaws.com)";

/** The policy of the deploy key: what the spec creates, what it reads and tags. */
const awsDeployActions = (resources: string[]) => {
  const lb = resources.includes("aws_lb");
  return [...used(AWS_ACTIONS, resources), ...AWS_READS, ...(lb ? [...AWS_LB_READS, AWS_LB_ROLE] : [])];
};

/** Vultr resources, in the words of its panel. */
const VULTR_ITEMS: Record<string, string> = {
  vultr_instance: "instances",
  vultr_iso_private: "ISOs",
  vultr_firewall_group: "firewall groups",
  vultr_firewall_rule: "firewall groups",
  vultr_load_balancer: "load balancers",
};

/** DigitalOcean resources, for the purpose. */
const DO_ITEMS: Record<string, string> = {
  digitalocean_droplet: "machines",
  digitalocean_loadbalancer: "load balancers",
  digitalocean_firewall: "firewalls",
  digitalocean_custom_image: "Talos image",
  digitalocean_ssh_key: "an SSH key nobody uses (DigitalOcean asks for one)",
};

/** Hetzner resources, for the purpose: its tokens cannot be limited to them. */
const HETZNER_ITEMS: Record<string, string> = {
  hcloud_server: "servers",
  hcloud_firewall: "firewalls",
  hcloud_load_balancer: "load balancers",
  hcloud_load_balancer_service: "load balancers",
  hcloud_load_balancer_target: "load balancers",
};

const TABLES: Record<Spec["provider"], Record<string, string>> = {
  digitalocean: DO_SCOPES,
  hetzner: HETZNER_ITEMS,
  vultr: VULTR_ITEMS,
  gcp: GCP_ROLES,
  aws: AWS_ACTIONS,
};

const unique = (items: (string | undefined)[]) => [...new Set(items.filter((i): i is string => !!i))];

/** What a table gives for the resources present, in the order of the table. */
const used = (table: Record<string, string>, resources: string[]) => unique(Object.keys(table).filter((r) => resources.includes(r)).map((r) => table[r]));

const LB_ADMIN = "roles/compute.loadBalancerAdmin";
/** The roles of the deploy account; loadBalancerAdmin already holds what publicIpAdmin gives. */
const gcpRoles = (resources: string[]) => {
  const roles = used(GCP_ROLES, resources);
  return roles.includes(LB_ADMIN) ? roles.filter((r) => r !== "roles/compute.publicIpAdmin") : roles;
};

/** What every provider's token shares: what the spec creates and whether the autoscaler keeps a copy. */
interface Deploy {
  spec: Spec;
  resources: string[];
  autoscaled: boolean;
  /** The token, as a Requirement without its provider details. */
  base: { kept: Requirement["kept"]; secret: true };
  label: string;
  note: (text: string) => string;
}

const creates = (d: Deploy, table: Record<string, string>) => `Creates the ${used(table, d.resources).join(", ")} of '${d.spec.name}' in ${d.label}.`;

const PROVIDER_TOKENS: Record<Spec["provider"], (d: Deploy) => Requirement[]> = {
  digitalocean: (d) => [{
    name: "DIGITALOCEAN_TOKEN",
    purpose: creates(d, DO_ITEMS),
    ...d.base,
    permissions: [
      ...used(DO_SCOPES, d.resources),
      // The image the cache keeps in the account is only read (cache/).
      ...(d.spec.cache ? ["image: read"] : []),
      // The user's keys are only read; without them the cluster makes its own (digitalocean_ssh_key).
      ...(d.spec.providers.digitalocean?.sshKeys.length ? ["ssh_key: read"] : []),
      // Without account: the token of the DigitalOcean tests deployed clusters without it.
      "actions: read", "regions: read", "sizes: read", "vpc: read",
    ],
    create: "https://cloud.digitalocean.com/account/api/tokens",
    note: d.note("Choose \"Custom Scopes\", not \"Full Access\"."),
  }],
  hetzner: (d) => [{
    name: "HCLOUD_TOKEN",
    purpose: creates(d, HETZNER_ITEMS),
    ...d.base,
    permissions: ["Read & Write"],
    create: "https://console.hetzner.com/projects",
    note: d.note("Hetzner tokens reach a whole project and cannot be limited further: create a project only for this cluster, and the token in it (Security > API tokens)."),
  }],
  vultr: (d) => [{
    name: "VULTR_API_KEY",
    purpose: creates(d, VULTR_ITEMS),
    ...d.base,
    permissions: used(VULTR_ITEMS, d.resources),
    create: "https://my.vultr.com/settings/#settingsapi",
    note: d.note(`A Vultr API key has the permissions of its user. Create a user for stardust with only those permissions, enable its API key, and in Access Control allow only your address${d.autoscaled ? " and the addresses of the nodes" : ""}.`),
  }],
  gcp: (d) => [
    {
      name: "GOOGLE_CREDENTIALS",
      purpose: `Key (JSON) of a service account that creates the machines, ${d.resources.includes("google_compute_backend_service") ? "load balancers, " : ""}addresses and firewalls of '${d.spec.name}' in ${d.label}.`,
      ...d.base,
      permissions: gcpRoles(d.resources),
      create: "https://console.cloud.google.com/iam-admin/serviceaccounts",
      note: d.note("Create a service account only for stardust, grant it these roles on the project, and add a JSON key."),
    },
    { name: "GOOGLE_PROJECT", purpose: "Id of the Google Cloud project the cluster goes in.", kept: "local", secret: false, permissions: [] },
  ],
  aws: (d) => [
    {
      name: "AWS_ACCESS_KEY_ID",
      purpose: `Access key of an IAM user that creates the network, machines, ${d.resources.includes("aws_lb") ? "load balancers, " : ""}addresses and security groups of '${d.spec.name}' in ${d.label}.`,
      ...d.base,
      secret: false,
      permissions: awsDeployActions(d.resources),
      create: "https://console.aws.amazon.com/iam/home#/users",
      note: d.note("Create an IAM user only for stardust, attach to it a policy with only these actions, and create an access key for it (\"Application running outside AWS\"). Not the root user's key."),
    },
    { name: "AWS_SECRET_ACCESS_KEY", purpose: "Secret of that access key.", ...d.base, permissions: [] },
  ],
};

/** The token that creates the machines, limited to what this spec creates. */
function deployCredentials(spec: Spec): Requirement[] {
  const resources = Object.keys(compile(spec).resource ?? {});
  // Talos and tls resources run on this machine and need no token, and terraform_data only lives in the
  // state. Anything else without a permission here would fail in the middle of an apply, so it fails here first.
  const local = (r: string) => r.startsWith("talos_") || r.startsWith("tls_") || r === "terraform_data";
  const unknown = resources.filter((r) => !local(r) && !(r in TABLES[spec.provider]));
  if (unknown.length) throw new Error(`No permission is known for ${unknown.join(", ")}; add it to src/requirements.ts.`);
  const autoscaled = spec.pools.some((p) => p.autoscale);
  // The deploy token never leaves this machine: the autoscaler has a token of its own.
  const d: Deploy = { spec, resources, autoscaled, base: { kept: "local", secret: true }, label: CATALOG.providers[spec.provider].label, note: (text) => text };
  return [...PROVIDER_TOKENS[spec.provider](d), ...(autoscaled ? [autoscalerCredential(d)] : [])];
}

/**
 * What the agent's OpenTofu does when a pool grows or shrinks: it reads every
 * resource of the cluster, creates and deletes machines, and updates the load
 * balancer of the pool and the firewall between the nodes (both list machines
 * by id or address). It never creates or deletes firewalls, load balancers or images.
 */
const has = (d: Deploy, resource: string) => d.resources.includes(resource);

const AUTOSCALER_PERMISSIONS: Record<Spec["provider"], (d: Deploy) => { permissions: string[]; create: string; note: string }> = {
  digitalocean: (d) => ({
    permissions: [
      `droplet: ${CRUD}`,
      ...(has(d, "digitalocean_loadbalancer") ? ["load_balancer: read, update"] : []),
      // Measured in the DigitalOcean test of 2026-12-06: the peers firewall lists the nodes by
      // address, so a new machine updates it; and a droplet with tags needs tag: create.
      ...(has(d, "digitalocean_firewall") ? ["firewall: read, update"] : []),
      "tag: create, read",
      ...(has(d, "digitalocean_custom_image") || d.spec.cache ? ["image: read"] : []),
      // The agent's OpenTofu reads the key the droplets name: the user's, or the cluster's own.
      "ssh_key: read",
      "actions: read", "regions: read", "sizes: read", "vpc: read",
    ],
    create: "https://cloud.digitalocean.com/account/api/tokens",
    note: "A token apart from DIGITALOCEAN_TOKEN, with Custom Scopes: it cannot create or delete firewalls, load balancers or images.",
  }),
  hetzner: () => ({
    permissions: ["Read & Write"],
    create: "https://console.hetzner.com/projects",
    note: "A token apart from HCLOUD_TOKEN, in the same project. Hetzner cannot limit it further; being apart, it can be revoked without touching the deploy token.",
  }),
  vultr: (d) => ({
    // Measured on Vultr on 2026-12-07: the agent's OpenTofu reads the Talos ISO and the firewall group, and a
    // node added or removed changes its rules, which Vultr counts as updating the group (no create or delete).
    permissions: ["instances", "ISOs: list, read", "firewall groups: list, read, update", ...(has(d, "vultr_load_balancer") ? ["load balancers"] : [])],
    create: "https://my.vultr.com/settings/#settingsapi",
    note: "The key of another Vultr user with only these permissions; in Access Control allow only the addresses of the nodes.",
  }),
  gcp: () => ({
    // Measured on Google Cloud on 2026-12-07: every node has a reserved address, which instanceAdmin cannot create,
    // and the firewall rules list every node's address, so a node added or removed updates them. On 2026-12-08 a
    // custom role replaced roles/compute.securityAdmin, which also creates and deletes firewalls.
    permissions: ["roles/compute.instanceAdmin.v1", "roles/compute.publicIpAdmin", "roles/compute.viewer", GCP_FIREWALL_ROLE.name],
    create: "https://console.cloud.google.com/iam-admin/serviceaccounts",
    note: `The JSON key of another service account, with only these roles: it creates machines and their addresses, updates the firewall rules to let them in, and reads the rest. ${GCP_FIREWALL_ROLE.name} is a custom role of the project with only ${GCP_FIREWALL_ROLE.permissions.join(" and ")}: it cannot create or delete firewalls.`,
  }),
  aws: (d) => ({
    // A node added or removed: its machine and address, the rules that list its address, its place in the
    // balancer of its pool. It never creates or deletes the network, the groups or the balancers.
    permissions: [
      AWS_ACTIONS.aws_instance!, AWS_ACTIONS.aws_eip!, AWS_ACTIONS.aws_eip_association!, AWS_ACTIONS.aws_vpc_security_group_ingress_rule!,
      ...(has(d, "aws_lb") ? [AWS_ACTIONS.aws_lb_target_group_attachment!, "elasticloadbalancing:Describe*"] : []),
      ...AWS_READS,
    ],
    create: "https://console.aws.amazon.com/iam/home#/users",
    note: "The access key of another IAM user with only these actions, given as <access key id>:<secret access key>. It cannot create or delete the network, the security groups or the load balancers.",
  }),
};

/**
 * The custom role that lets the autoscaler change the addresses in the firewall rules of the cluster and nothing
 * else (measured on 2026-12-08: updating a rule also asks for updatePolicy on the network).
 */
export const GCP_FIREWALL_ROLE = {
  id: "stardustFirewallRules",
  name: "projects/GOOGLE_PROJECT/roles/stardustFirewallRules",
  title: "stardust firewall rules",
  // securityPolicies.update: the policy of the API load balancer lists every node too. Not measured in a real test yet.
  permissions: ["compute.firewalls.update", "compute.networks.updatePolicy", "compute.securityPolicies.update"],
};

function autoscalerCredential(d: Deploy): Requirement {
  return {
    name: AUTOSCALER_TOKEN,
    purpose: `Lets the autoscaler of '${d.spec.name}' create and delete the machines of its autoscaled pools.`,
    kept: "cluster",
    secret: true,
    ...AUTOSCALER_PERMISSIONS[d.spec.provider](d),
  };
}

/** Volumes on Vultr: the key of another user, which the disk driver uses from the nodes. */
const vultrStorageCredential = (): Requirement => ({
  name: STORAGE.tokenEnv,
  purpose: "Lets the cluster create, attach and delete its disks (volumes).",
  kept: "cluster",
  secret: true,
  // Measured on 2026-12-07 (docs/vultr.md): the driver also lists the file systems (VFS) before it creates a disk.
  permissions: ["block storage", "instances", "VFS: list, read"],
  create: "https://my.vultr.com/settings/#settingsapi",
  note: "The key of another Vultr user, apart from VULTR_API_KEY, with only these permissions. Without VFS list and read no disk is created, though the driver never makes a file system. The driver calls Vultr from the nodes: in Access Control allow their addresses, which change when nodes are replaced. It reaches every disk of the account.",
});

/** Volumes: a separate token, kept in the cluster by the disk driver. */
const STORAGE_CREDENTIALS: Partial<Record<Spec["provider"], () => Requirement>> = { vultr: () => vultrStorageCredential(), gcp: () => googleStorageCredential(), aws: () => awsStorageCredential() };
const storageCredential = (provider: Spec["provider"]): Requirement => (STORAGE_CREDENTIALS[provider] ?? digitalOceanStorageCredential)();

/**
 * Volumes on AWS: the key of another IAM user, which the EBS driver and the node guard use from the cluster.
 * From the driver's example policy, without its snapshots; not measured in a real test yet.
 */
const awsStorageCredential = (): Requirement => ({
  name: STORAGE.tokenEnv,
  purpose: "Lets the cluster create, attach, grow and delete its disks (volumes), and tells the node guard whether a machine is off.",
  kept: "cluster",
  secret: true,
  permissions: ["ec2:CreateVolume, ec2:DeleteVolume, ec2:AttachVolume, ec2:DetachVolume, ec2:ModifyVolume", "ec2:CreateTags (only on volumes, when they are created)", "ec2:Describe*"],
  create: "https://console.aws.amazon.com/iam/home#/users",
  note: "The access key of another IAM user, apart from AWS_ACCESS_KEY_ID, given as <access key id>:<secret access key>. It reaches every disk of the account; an account only for this cluster isolates it.",
});

/** Volumes on Google Cloud: the key of another service account, which the disk driver uses from the cluster. */
const googleStorageCredential = (): Requirement => ({
  name: STORAGE.tokenEnv,
  purpose: "Lets the cluster create, attach and delete its disks (volumes).",
  kept: "cluster",
  secret: true,
  // storageAdmin creates, grows and deletes disks; attaching one to a machine is in instanceAdmin.v1.
  permissions: ["roles/compute.storageAdmin", "roles/compute.instanceAdmin.v1"],
  create: "https://console.cloud.google.com/iam-admin/serviceaccounts",
  note: "The JSON key of another service account, apart from GOOGLE_CREDENTIALS, with only these roles on the project. It reaches every disk of the project; a project only for this cluster isolates it.",
});

const digitalOceanStorageCredential = (): Requirement => ({
  name: STORAGE.tokenEnv,
  purpose: "Lets the cluster create, attach and delete its disks (volumes).",
  kept: "cluster",
  secret: true,
  // Measured in the DigitalOcean test of docs/volumes.md.
  permissions: [
    "block_storage: create, read, delete",
    "block_storage_action: create, read",
    "block_storage_snapshot: create, read, delete",
    "tag: create, read",
    "droplet: read", "actions: read", "account: read",
  ],
  create: "https://cloud.digitalocean.com/account/api/tokens",
  note: "A token apart from DIGITALOCEAN_TOKEN, with Custom Scopes. It reaches every volume of the account; a DigitalOcean team only for this cluster isolates it.",
});

/** Where the databases are backed up: S3-compatible storage outside the cluster. */
const backupCredentials = (): Requirement[] => [
  { name: "STARDUST_BACKUP_ENDPOINT", purpose: "Host of the S3-compatible storage for the backups, such as nyc3.digitaloceanspaces.com.", kept: "cluster", secret: false, permissions: [] },
  { name: "STARDUST_BACKUP_BUCKET", purpose: "Bucket of the backups.", kept: "cluster", secret: false, permissions: [] },
  {
    name: "STARDUST_BACKUP_ACCESS_KEY",
    purpose: "Access key of the backup storage.",
    kept: "cluster",
    secret: true,
    permissions: ["read and write on that bucket only"],
    note: "DigitalOcean Spaces, Cloudflare R2 and Amazon S3 all can limit a key to one bucket.",
  },
  { name: "STARDUST_BACKUP_SECRET_KEY", purpose: "Secret of that access key.", kept: "cluster", secret: true, permissions: [] },
  {
    name: "STARDUST_BACKUP_PASSWORD",
    purpose: "Encrypts the backups; at least 16 characters. Without it they cannot be restored.",
    kept: "cluster",
    secret: true,
    permissions: [],
    note: "Keep it somewhere outside the cluster too: it is the same for every cluster that restores these backups.",
  },
  { name: "STARDUST_BACKUP_REGION", purpose: "Region of the storage.", kept: "cluster", secret: false, optional: "only for storage that demands its own, such as Amazon S3 outside us-east-1", permissions: [] },
];

/** What the apps need: a registry token for private images, the password of their secrets files. */
function appCredentials(spec: Spec): Requirement[] {
  const apps = spec.apps ?? [];
  if (!apps.length) return [];
  const out: Requirement[] = [
    { name: REGISTRY_ENV.userEnv, purpose: "GitHub user or organization that owns the images.", kept: "cluster", secret: false, optional: "when every image is public", permissions: [] },
    {
      name: REGISTRY_ENV.tokenEnv,
      purpose: "Lets the cluster pull the private images of the apps from ghcr.io.",
      kept: "cluster",
      secret: true,
      optional: "when every image is public",
      permissions: ["read:packages"],
      create: "https://github.com/settings/tokens/new?scopes=read:packages",
      note: "A classic token with only read:packages.",
    },
  ];
  if (apps.some((a) => a.secrets)) {
    out.push({
      name: PASSWORD_ENV,
      purpose: `Opens the encrypted files of variables of the apps (${unique(apps.map((a) => a.secrets)).join(", ")}).`,
      kept: "local",
      secret: true,
      permissions: [],
      note: "The one the files were encrypted with (secrets-set). It can come from Infisical (docs/tokens.md).",
    });
  }
  return out;
}

/**
 * Cloudflare, for what the spec puts there: the load balancer in front of a
 * standby cluster (traffic/cloudflare.ts) and the monitor's Worker
 * (monitor/cloudflare.ts). One token with the permissions of both.
 */
const CLOUDFLARE_USES = {
  traffic: {
    use: "the load balancer in front of both clusters",
    permissions: ["Account: Load Balancing: Monitors and Pools: Edit", "Zone: Load Balancers: Edit", "Zone: Zone: Read"],
    note: "Load Balancing is a paid add-on of the zone; it must be enabled first.",
    more: [] as Requirement[],
  },
  monitor: {
    use: "the monitor's Worker, its D1 database and its emails",
    permissions: ["Account: Workers Scripts: Edit", "Account: D1: Edit", "Account: Email Routing Addresses: Read"],
    note: undefined,
    more: [
      { name: "STARDUST_MONITOR_FROM", purpose: "Sender of the alerts, on a domain with Email Routing.", kept: "local", secret: false, permissions: [] },
      { name: "STARDUST_MONITOR_TO", purpose: "Who receives the alerts: a verified destination address of Email Routing.", kept: "local", secret: false, permissions: [] },
    ] as Requirement[],
  },
};

function cloudflareCredentials(spec: Spec): Requirement[] {
  const uses = [
    ...((spec.standby ?? spec.pair)?.traffic === "cloudflare" ? [CLOUDFLARE_USES.traffic] : []),
    ...(spec.monitor === "cloudflare" ? [CLOUDFLARE_USES.monitor] : []),
  ];
  if (!uses.length) return [];
  return [
    {
      name: CLOUDFLARE.tokenEnv,
      purpose: `Creates ${uses.map((u) => u.use).join(", and ")} in Cloudflare.`,
      kept: "local",
      secret: true,
      permissions: uses.flatMap((u) => u.permissions),
      create: "https://dash.cloudflare.com/profile/api-tokens",
      note: uses.find((u) => u.note)?.note,
    },
    { name: CLOUDFLARE.accountEnv, purpose: "Id of the Cloudflare account (32 characters, in the dashboard's URL).", kept: "local", secret: false, permissions: [] },
    ...uses.flatMap((u) => u.more),
  ];
}

/**
 * The token that lets stardust create the Cloudflare ones above, and the R2 bucket
 * and key of the backups, instead of the person (cloudflare-setup.ts).
 */
const cloudflareSetupCredential = (): Requirement => ({
  name: CLOUDFLARE.setupTokenEnv,
  purpose: "Lets stardust create for you the Cloudflare tokens of this spec and, for the backups, an R2 bucket with a key limited to it (cloudflare_setup).",
  kept: "local",
  secret: true,
  optional: "when you create the Cloudflare token and the backup key yourself",
  permissions: CLOUDFLARE.setupPermissions,
  create: "https://dash.cloudflare.com/?to=/:account/api-tokens",
  note: "An account token (Manage Account > Account API Tokens > Create Token > Custom). Delete it when the cluster's credentials are created, or keep it to create them again.",
});

/** Optional: the key that creates the Vultr users of the cluster for the person. */
const vultrSetupCredential = (): Requirement => ({
  name: VULTR_SETUP.env,
  purpose: "Lets stardust create for you the Vultr users above (for a witness, its one user), each with a policy of only its permissions, their keys, and their Access Control (vultr_setup).",
  kept: "local",
  secret: true,
  optional: "when you create the Vultr users and keys yourself",
  permissions: VULTR_SETUP.permissions,
  create: "https://my.vultr.com/settings/#settingsapi",
  note: "The key of a service user whose policy allows only these actions. Keep it on this computer: run vultr_setup again after apply to allow the addresses of the nodes.",
});

/** Optional: the DigitalOcean token that creates the Spaces bucket and key of the backups. */
const spacesSetupCredential = (): Requirement => ({
  name: SPACES_SETUP.env,
  purpose: "Lets stardust create for you, for the backups, a Spaces bucket of DigitalOcean with a key limited to it (spaces_setup).",
  kept: "local",
  secret: true,
  optional: "when the backups go to R2 (cloudflare_setup) or you create their key yourself",
  permissions: SPACES_SETUP.permissions,
  create: "https://cloud.digitalocean.com/account/api/tokens",
  note: "Choose \"Custom Scopes\". Spaces costs 5 USD a month per account, with 250 GiB included. Delete the token when the key is created.",
});

/** A backup credential of a standby: the main cluster's value, not one of its own. */
const sameAsMain = (r: Requirement): Requirement => ({ ...r, note: `The same as in the main cluster (standby.of): the copies are made from its backups.${r.note ? ` ${r.note}` : ""}` });

export function requirements(spec: Spec): Requirement[] {
  const p = spec.platform;
  const backups = !!p && (p.mysql.length > 0 || p.postgres.length > 0);
  // A standby makes its copies from the main cluster's backups, so it needs the same keys and password; its own
  // bucket (cloudflare_setup, spaces_setup) would be the wrong one. Seen on 2026-12-08: apply of a standby stopped.
  const copies = !backups && !!spec.standby?.databases.length;
  const cloudflare = cloudflareCredentials(spec);
  return [
    ...deployCredentials(spec),
    ...(p?.storage ? [storageCredential(spec.provider)] : []),
    ...(backups ? backupCredentials() : copies ? backupCredentials().map(sameAsMain) : []),
    ...appCredentials(spec),
    ...cloudflare,
    ...(backups || cloudflare.length ? [cloudflareSetupCredential()] : []),
    ...(backups ? [spacesSetupCredential()] : []),
    ...(spec.provider === "vultr" ? [vultrSetupCredential()] : []),
  ];
}

/**
 * What a cache spec needs (cache/): a token that keeps images in the account.
 * Measured on 2026-12-08 with a token of only these: it created the cache with its registry,
 * grew its volume, added a region to its image and deleted it all.
 */
export function cacheRequirements(c: Cache): Requirement[] {
  return [{
    name: "DIGITALOCEAN_TOKEN", purpose: `Keeps the Talos images of cache '${c.name}' in the account${c.registry ? ", and creates the machine of its registry, with its address, firewall and volume" : ""}.`, kept: "local", secret: true,
    permissions: [
      "image: create, read, update, delete", "actions: read", "regions: read",
      // The machine of the registry, its address, firewall and volume (cache/registry.ts): as the witness with telemetry.
      ...(c.registry ? [`droplet: ${CRUD}`, `reserved_ip: ${CRUD}`, `firewall: ${CRUD}`, "block_storage: create, read, update, delete", "block_storage_action: create, read", "sizes: read", "vpc: read"] : []),
    ],
    create: "https://cloud.digitalocean.com/account/api/tokens", note: "Choose \"Custom Scopes\". A token apart from the clusters': theirs only reads the image.",
  }];
}

/** The roles of the service account of a witness on Google Cloud (witness/machines.ts). */
const GCP_WITNESS_ROLES = ["roles/compute.instanceAdmin.v1", "roles/compute.networkAdmin", "roles/compute.securityAdmin"];

/** What a witness spec needs (witness/): its provider's token, the clusters' key and the channels of the alerts. */
export function witnessRequirements(w: Witness): Requirement[] {
  const token: Record<Witness["provider"], Requirement> = {
    digitalocean: {
      name: "DIGITALOCEAN_TOKEN", purpose: `Creates the witness '${w.name}': a machine, its reserved address and firewall${w.telemetry ? ", and the volume of the metrics" : ""}.`, kept: "local", secret: true,
      permissions: [
        `droplet: ${CRUD}`, `reserved_ip: ${CRUD}`, `firewall: ${CRUD}`, "actions: read", "regions: read", "sizes: read", "image: read", "vpc: read",
        // The volume that keeps the metrics (witness/telemetry.ts).
        ...(w.telemetry ? ["block_storage: create, read, update, delete", "block_storage_action: create, read"] : []),
      ],
      create: "https://cloud.digitalocean.com/account/api/tokens", note: "Choose \"Custom Scopes\". The clusters' token does not have reserved_ip.",
    },
    hetzner: {
      name: "HCLOUD_TOKEN", purpose: `Creates the witness '${w.name}': a server, its primary address and firewall.`, kept: "local", secret: true,
      permissions: ["Read & Write"], create: "https://console.hetzner.com/projects", note: "Hetzner tokens reach a whole project: create a project only for the witness.",
    },
    vultr: {
      name: "VULTR_API_KEY", purpose: `Creates the witness '${w.name}': an instance, its reserved address and firewall group${w.telemetry ? ", and the volume of the metrics" : ""}.`, kept: "local", secret: true,
      // The volume that keeps the metrics (witness/machines.ts). Not measured in a real test yet.
      permissions: ["instances", "reserved IPs", "firewall groups", ...(w.telemetry ? ["block storage"] : [])], create: "https://my.vultr.com/settings/#settingsapi",
      note: "Or let vultr_setup make its user and key with STARDUST_VULTR_SETUP_KEY: set adminCidrs in the witness spec first, the addresses this computer calls Vultr from.",
    },
    gcp: {
      name: "GOOGLE_CREDENTIALS", purpose: `Key (JSON) of a service account that creates the witness '${w.name}': a network of its own with its firewall rules, a static address, the machine${w.telemetry ? " and the disk of the metrics" : ""}.`, kept: "local", secret: true,
      // Not measured in a real test yet. instanceAdmin.v1: the machine and its disks; networkAdmin: the network,
      // subnetwork and address; securityAdmin: the firewall rules, which networkAdmin cannot create.
      permissions: [...GCP_WITNESS_ROLES],
      create: "https://console.cloud.google.com/iam-admin/serviceaccounts",
      note: "Create a project only for the witness (these roles reach every network and machine of the project), a service account in it with these roles, and a JSON key. gcp_setup does not take a witness spec yet.",
    },
  };
  const smtpOnly = "unless the alerts go only by ntfy";
  return [
    token[w.provider],
    ...(w.provider === "gcp" ? [{ name: "GOOGLE_PROJECT", purpose: "Id of the Google Cloud project the witness goes in.", kept: "local", secret: false, permissions: [] } satisfies Requirement] : []),
    { name: WITNESS_ENV.password, purpose: "The clusters report to the witness with a key made from it: the same as theirs.", kept: "local", secret: true, permissions: [] },
    { name: WITNESS_ENV.smtp, purpose: "Email of the alerts: smtps://user:password@host:465, such as the SMTP credentials of Amazon SES.", kept: "local", secret: true, optional: smtpOnly, permissions: ["sending from STARDUST_MONITOR_FROM only"] },
    { name: WITNESS_ENV.from, purpose: "Sender of the alert emails.", kept: "local", secret: false, optional: smtpOnly, permissions: [] },
    { name: WITNESS_ENV.to, purpose: "Who receives the alert emails.", kept: "local", secret: false, optional: smtpOnly, permissions: [] },
    { name: WITNESS_ENV.ntfy, purpose: "ntfy topic of the alerts, such as https://ntfy.sh/a-hard-to-guess-name.", kept: "local", secret: false, optional: "unless the alerts go only by email", permissions: [] },
    ...(w.provider === "vultr" ? [vultrSetupCredential()] : []),
  ];
}

/**
 * Which are given: `set` in the environment, `saved` in the encrypted file of
 * the cluster (credentials.ts), or `missing`. Never the values.
 */
export function formatRequirements(list: Requirement[], env: Record<string, string | undefined> = process.env, saved: string[] = []): string {
  const state = (r: Requirement) => (env[r.name]?.trim() ? "set" : saved.includes(r.name) ? "saved" : undefined);
  const lines: string[] = [];
  const missing = list.filter((r) => !r.optional && !state(r)).map((r) => r.name);
  for (const r of list) {
    lines.push(`${r.name} [${state(r) ?? (r.optional ? `optional: ${r.optional}` : "missing")}]${r.kept === "cluster" ? " (kept in the cluster)" : ""}`);
    lines.push(`  ${r.purpose}`);
    if (r.permissions.length) lines.push(`  Allow only: ${r.permissions.join("; ")}`);
    if (r.create) lines.push(`  Create it at: ${r.create}`);
    if (r.note) lines.push(`  ${r.note}`);
  }
  lines.push("", missing.length ? `Missing: ${missing.join(", ")}.` : "Every required credential is set.");
  return lines.join("\n");
}
