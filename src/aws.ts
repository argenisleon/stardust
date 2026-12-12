import { createHash, createHmac } from "node:crypto";

/**
 * The few calls stardust makes to AWS itself (check, power_on, the machine sizes), signed with Signature
 * Version 4: no SDK, as for the other clouds. OpenTofu makes every other call.
 */

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

export interface AwsKey { id: string; secret: string }

/** EC2 Query API version these calls are written against. */
const EC2_VERSION = "2016-11-15";

/**
 * A key kept in the cluster is one value, `<access key id>:<secret access key>`, as every other token of
 * stardust is one value; the key of the deployment is the two variables AWS tools read.
 */
export function parseAwsKey(value: string): AwsKey | string {
  const [id = "", secret = "", ...rest] = value.trim().split(":");
  if (rest.length || !/^(AKIA|ASIA)[A-Z0-9]{12,}$/.test(id) || secret.length < 20) {
    return "It is not an AWS access key: give it as <access key id>:<secret access key>, the two values AWS shows when the key is created.";
  }
  return { id, secret };
}

/** The key of the deployment, from AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY. */
export function deployKey(env: Env): AwsKey | undefined {
  const id = env.AWS_ACCESS_KEY_ID?.trim();
  const secret = env.AWS_SECRET_ACCESS_KEY?.trim();
  return id && secret ? { id, secret } : undefined;
}

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** The headers of a request signed with Signature Version 4. */
export function signV4(key: AwsKey, o: { service: string; region: string; host: string; body: string; now?: Date; contentType?: string }): Record<string, string> {
  const amzDate = (o.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const contentType = o.contentType ?? "application/x-www-form-urlencoded; charset=utf-8";
  const headers = `content-type:${contentType}\nhost:${o.host}\nx-amz-date:${amzDate}\n`;
  const signed = "content-type;host;x-amz-date";
  const canonical = ["POST", "/", "", headers, signed, sha256(o.body)].join("\n");
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const signingKey = ["aws4_request"].reduce((k, part) => hmac(k, part), hmac(hmac(hmac(`AWS4${key.secret}`, day), o.region), o.service));
  const signature = createHmac("sha256", signingKey).update(toSign).digest("hex");
  return {
    "content-type": contentType,
    "x-amz-date": amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${key.id}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  };
}

/** The code and message of an AWS error answer, such as UnauthorizedOperation. */
function awsError(xml: string): { code: string; message: string } {
  return { code: /<Code>([^<]*)<\/Code>/.exec(xml)?.[1] ?? "", message: /<Message>([^<]*)<\/Message>/.exec(xml)?.[1] ?? "" };
}

/** A call to a Query API (EC2, STS): the HTTP status and the XML it answered. */
/** The Query API version of each service stardust calls. */
const VERSIONS = { ec2: EC2_VERSION, sts: "2011-06-15", elasticloadbalancing: "2015-12-01" };

export async function awsQuery(key: AwsKey, o: { service: keyof typeof VERSIONS; region: string; params: Record<string, string> }, request: Fetch = fetch): Promise<{ status: number; xml: string }> {
  const host = `${o.service}.${o.region}.amazonaws.com`;
  const version = VERSIONS[o.service];
  const body = new URLSearchParams({ ...o.params, Version: version }).toString();
  const res = await request(`https://${host}/`, {
    method: "POST",
    headers: signV4(key, { service: o.service, region: o.region, host, body }),
    body,
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, xml: await res.text() };
}

/** Who the key is (STS GetCallerIdentity, which needs no permission): its ARN, or why it was refused. */
export async function callerArn(key: AwsKey, region: string, request: Fetch = fetch): Promise<{ arn?: string; error?: string }> {
  const { status, xml } = await awsQuery(key, { service: "sts", region, params: { Action: "GetCallerIdentity" } }, request);
  if (status === 200) return { arn: /<Arn>([^<]*)<\/Arn>/.exec(xml)?.[1] ?? "" };
  const e = awsError(xml);
  return { error: e.code === "InvalidClientTokenId" || e.code === "SignatureDoesNotMatch" ? "AWS does not accept this key: it was deleted, deactivated or mistyped." : `AWS answered HTTP ${status} ${e.code}: ${e.message}` };
}

export interface AwsInstance { id: string; name: string; state: string; type: string; zone: string; tags: Record<string, string> }

const tag = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? "";

/** The instances in the answer of DescribeInstances, each with its state (running, stopped...) and tags. */
export function parseInstances(xml: string): AwsInstance[] {
  // Each instance is an <item> of an <instancesSet>; its id comes first, and nothing inside it has another instanceId.
  return xml.split("<instanceId>").slice(1).map((chunk) => {
    const tags = Object.fromEntries([...chunk.matchAll(/<item>\s*<key>([^<]*)<\/key>\s*<value>([^<]*)<\/value>\s*<\/item>/g)].map((m) => [m[1]!, m[2]!]));
    return {
      id: chunk.slice(0, chunk.indexOf("<")),
      state: /<instanceState>\s*<code>\d+<\/code>\s*<name>([a-z-]+)<\/name>/.exec(chunk)?.[1] ?? "",
      type: tag(chunk, "instanceType"),
      zone: tag(chunk, "availabilityZone"),
      name: tags.Name ?? "",
      tags,
    };
  });
}

/** The instances of a cluster, by the tag every one of them has; terminated ones are left out. */
export async function clusterInstances(key: AwsKey, region: string, cluster: string, request: Fetch = fetch): Promise<AwsInstance[]> {
  const { status, xml } = await awsQuery(key, {
    service: "ec2", region,
    params: { Action: "DescribeInstances", "Filter.1.Name": "tag:stardust-cluster", "Filter.1.Value.1": cluster, MaxResults: "1000" },
  }, request);
  if (status !== 200) {
    const e = awsError(xml);
    throw new Error(`AWS did not list the machines (HTTP ${status} ${e.code}: ${e.message})`);
  }
  return parseInstances(xml).filter((i) => i.state !== "terminated");
}

/** Which of these instance types the zone offers now (DescribeInstanceTypeOfferings). */
export async function offeredTypes(key: AwsKey, region: string, zone: string, types: string[], request: Fetch = fetch): Promise<Set<string>> {
  const params: Record<string, string> = { Action: "DescribeInstanceTypeOfferings", LocationType: "availability-zone", "Filter.1.Name": "location", "Filter.1.Value.1": zone, "Filter.2.Name": "instance-type" };
  types.forEach((t, i) => (params[`Filter.2.Value.${i + 1}`] = t));
  const { status, xml } = await awsQuery(key, { service: "ec2", region, params }, request);
  if (status !== 200) throw new Error(`AWS answered HTTP ${status} ${awsError(xml).code}`);
  return new Set([...xml.matchAll(/<instanceType>([^<]*)<\/instanceType>/g)].map((m) => m[1]!));
}

/** The zones of the region where an instance type is offered. */
export async function zonesOffering(key: AwsKey, region: string, type: string, request: Fetch = fetch): Promise<string[]> {
  const { status, xml } = await awsQuery(key, {
    service: "ec2", region,
    params: { Action: "DescribeInstanceTypeOfferings", LocationType: "availability-zone", "Filter.1.Name": "instance-type", "Filter.1.Value.1": type },
  }, request);
  if (status !== 200) throw new Error(`AWS answered HTTP ${status} ${awsError(xml).code}`);
  return [...xml.matchAll(/<location>([^<]*)<\/location>/g)].map((m) => m[1]!);
}

/** Starts stopped instances. */
export async function startInstances(key: AwsKey, region: string, ids: string[], request: Fetch = fetch): Promise<void> {
  const params: Record<string, string> = { Action: "StartInstances" };
  ids.forEach((id, i) => (params[`InstanceId.${i + 1}`] = id));
  const { status, xml } = await awsQuery(key, { service: "ec2", region, params }, request);
  if (status !== 200) {
    const e = awsError(xml);
    throw new Error(`AWS did not start the machines (HTTP ${status} ${e.code}: ${e.message})`);
  }
}

/**
 * Whether the key may make these EC2 calls, asked with DryRun: AWS answers DryRunOperation when it may and
 * UnauthorizedOperation when it may not, without doing anything. Only for calls that take DryRun.
 */
export async function missingEc2Actions(key: AwsKey, region: string, actions: Record<string, Record<string, string>>, request: Fetch = fetch): Promise<string[]> {
  const missing: string[] = [];
  for (const [action, params] of Object.entries(actions)) {
    const { xml } = await awsQuery(key, { service: "ec2", region, params: { Action: action, DryRun: "true", ...params } }, request);
    if (awsError(xml).code === "UnauthorizedOperation") missing.push(`ec2:${action}`);
  }
  return missing;
}

/** The tag the EBS driver puts on every disk of a cluster (its --extra-tags), which destroy finds them by. */
export const AWS_VOLUME_TAG = "stardust-volumes";

/** The disks in the answer of DescribeVolumes. An attachment also names its disk, but is followed by its machine, not a size. */
export function parseVolumes(xml: string): { id: string; size: number }[] {
  return [...xml.matchAll(/<volumeId>(vol-[0-9a-f]+)<\/volumeId>\s*<size>(\d+)<\/size>/g)].map((m) => ({ id: m[1]!, size: Number(m[2]) }));
}

/** The disks the driver made for a cluster, by their tag. */
export async function clusterVolumes(key: AwsKey, region: string, cluster: string, request: Fetch = fetch): Promise<{ id: string; size: number }[]> {
  const { status, xml } = await awsQuery(key, {
    service: "ec2", region,
    params: { Action: "DescribeVolumes", "Filter.1.Name": `tag:${AWS_VOLUME_TAG}`, "Filter.1.Value.1": cluster, MaxResults: "500" },
  }, request);
  if (status !== 200) throw new Error(`AWS answered HTTP ${status} ${awsError(xml).code} about disks`);
  return parseVolumes(xml);
}

/** Deletes a disk; one already gone is not an error. */
export async function deleteVolume(key: AwsKey, region: string, id: string, request: Fetch = fetch): Promise<void> {
  const { status, xml } = await awsQuery(key, { service: "ec2", region, params: { Action: "DeleteVolume", VolumeId: id } }, request);
  if (status !== 200 && awsError(xml).code !== "InvalidVolume.NotFound") throw new Error(`AWS did not delete ${id} (HTTP ${status} ${awsError(xml).code})`);
}
