import { awsQuery, AWS_VOLUME_TAG, parseAwsKey, parseInstances, parseVolumes, type AwsKey } from "../aws.js";
import { CATALOG } from "../catalog.js";
import { diskOf } from "../disks.js";
import type { Account, Found, Owner, Scan } from "./providers.js";

/**
 * What stardust made in an AWS account, region by region (those of the catalog): the instances, Elastic IPs and
 * load balancers with the tag every resource of a cluster has (`stardust-cluster`, compile.ts), and the disks of its
 * volumes (`stardust-volumes`, storage.ts). Only Describe calls; nothing is changed. The root disk of a machine goes
 * with it, so it is not counted apart.
 */

type Request = typeof fetch;

const cluster = (name: string | undefined): Owner | undefined => (name ? { kind: "cluster", name } : undefined);

const entry = (owner: Owner | undefined, id: string, what: string, monthly: number | undefined): Found[] =>
  owner ? [{ provider: "aws", owner, id: `aws:${id}`, what, ...(monthly === undefined ? {} : { monthly: Math.round(monthly * 100) / 100 }), currency: "USD" }] : [];

async function ask(key: AwsKey, region: string, service: "ec2" | "elasticloadbalancing", params: Record<string, string>, request: Request): Promise<string> {
  const { status, xml } = await awsQuery(key, { service, region, params }, request);
  if (status !== 200) throw new Error(`HTTP ${status} ${/<Code>([^<]*)</.exec(xml)?.[1] ?? ""}`.trim());
  return xml;
}

const typePrice = (type: string) => Object.values(CATALOG.providers.aws.sizes).find((s) => s.type === type)?.monthly;
const ADDRESS_MONTHLY = CATALOG.providers.aws.perNode?.find((p) => /IPv4/.test(p.item))?.monthly ?? 3.65;
const BALANCER_MONTHLY = CATALOG.providers.aws.loadBalancer.monthly - ADDRESS_MONTHLY;

/** The Elastic IPs in the answer of DescribeAddresses, with the value of their stardust-cluster tag. */
export function parseAddresses(xml: string): { id: string; ip: string; cluster?: string }[] {
  // Each address starts with its publicIp and allocationId; its tags follow, up to the next address.
  return [...xml.matchAll(/<publicIp>([^<]*)<\/publicIp>\s*<allocationId>([^<]*)<\/allocationId>([\s\S]*?)(?=<publicIp>|<\/addressesSet>|$)/g)].map((m) => ({
    id: m[2]!, ip: m[1]!, cluster: /<key>stardust-cluster<\/key>\s*<value>([^<]*)<\/value>/.exec(m[3]!)?.[1],
  }));
}

/** The load balancers in the answer of DescribeLoadBalancers, and the cluster of each from DescribeTags. */
export function parseBalancers(lbs: string, tags: string): { arn: string; name: string; cluster?: string }[] {
  const owners = new Map([...tags.matchAll(/<ResourceArn>([^<]*)<\/ResourceArn>([\s\S]*?)<\/member>\s*<\/Tags>/g)].map((m) => {
    const value = /<Value>([^<]*)<\/Value>\s*<Key>stardust-cluster<\/Key>|<Key>stardust-cluster<\/Key>\s*<Value>([^<]*)<\/Value>/.exec(m[2]!);
    return [m[1]!, value?.[1] ?? value?.[2]] as const;
  }));
  return [...lbs.matchAll(/<LoadBalancerArn>([^<]*)<\/LoadBalancerArn>[\s\S]*?<LoadBalancerName>([^<]*)<\/LoadBalancerName>/g)]
    .map((m) => ({ arn: m[1]!, name: m[2]!, cluster: owners.get(m[1]!) }));
}

async function balancers(key: AwsKey, region: string, request: Request): Promise<Found[]> {
  const lbs = await ask(key, region, "elasticloadbalancing", { Action: "DescribeLoadBalancers" }, request);
  const arns = [...lbs.matchAll(/<LoadBalancerArn>([^<]*)</g)].map((m) => m[1]!);
  let tags = "";
  // DescribeTags takes 20 balancers at a time.
  for (let i = 0; i < arns.length; i += 20) {
    const params: Record<string, string> = { Action: "DescribeTags" };
    arns.slice(i, i + 20).forEach((arn, j) => (params[`ResourceArns.member.${j + 1}`] = arn));
    tags += await ask(key, region, "elasticloadbalancing", params, request);
  }
  return parseBalancers(lbs, tags).flatMap((b) => entry(cluster(b.cluster), `lb:${b.arn}`, `load balancer ${b.name} (${region})`, BALANCER_MONTHLY));
}

async function region(key: AwsKey, where: string, scan: Scan, request: Request): Promise<void> {
  const tagged = { "Filter.1.Name": "tag-key", "Filter.1.Value.1": "stardust-cluster" };
  const kinds: [string, () => Promise<Found[]>][] = [
    ["instances", async () => parseInstances(await ask(key, where, "ec2", { Action: "DescribeInstances", ...tagged }, request))
      .filter((i) => i.state !== "terminated")
      .flatMap((i) => entry(cluster(i.tags["stardust-cluster"]), `instance:${i.id}`, `instance ${i.name || i.id} (${i.type}, ${i.zone || where}, ${i.state})`, typePrice(i.type)))],
    ["Elastic IPs", async () => parseAddresses(await ask(key, where, "ec2", { Action: "DescribeAddresses", ...tagged }, request))
      .flatMap((a) => entry(cluster(a.cluster), `eip:${a.id}`, `Elastic IP ${a.ip} (${where})`, ADDRESS_MONTHLY))],
    ["volumes", async () => {
      const xml = await ask(key, where, "ec2", { Action: "DescribeVolumes", "Filter.1.Name": "tag-key", "Filter.1.Value.1": AWS_VOLUME_TAG }, request);
      const owners = new Map([...xml.matchAll(/<volumeId>(vol-[0-9a-f]+)<\/volumeId>\s*<size>\d+<\/size>[\s\S]*?<key>stardust-volumes<\/key>\s*<value>([^<]*)<\/value>/g)].map((m) => [m[1]!, m[2]!]));
      return parseVolumes(xml).flatMap((v) => entry(cluster(owners.get(v.id)), `volume:${v.id}`, `volume ${v.id} (${v.size} GiB, ${where})`, v.size * (diskOf("aws", where)?.monthlyPerGib ?? 0.08)));
    }],
    ["load balancers", () => balancers(key, where, request)],
  ];
  for (const [kind, read] of kinds) {
    try {
      scan.found.push(...(await read()));
      scan.read.add(`aws:${kind}`);
    } catch (err) {
      scan.notes.push(`aws: could not list ${kind} in ${where} (${(err as Error).message})`);
    }
  }
}

/** Every region of the catalog with the account's key (`<id>:<secret>`). */
export async function scanAws(a: Account, scan: Scan, request: Request): Promise<void> {
  const key = parseAwsKey(a.token);
  if (typeof key === "string") {
    scan.notes.push(`aws: the key of ${a.from.join(", ")} is not one (${key})`);
    return;
  }
  await Promise.all(CATALOG.providers.aws.regions.map((r) => region(key, r, scan, request)));
}
