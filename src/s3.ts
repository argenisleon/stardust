import { createHash, createHmac } from "node:crypto";

/** Reads a bucket of S3-compatible storage, only to list what is there. */
export interface BucketConfig {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** Unset: us-east-1, as the other backup tools sign. The host name says nothing reliable about it. */
  region?: string;
}

export const DEFAULT_REGION = "us-east-1";

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** AWS signature version 4 of a request without a body. */
export function signedHeaders(config: BucketConfig, path: string, query: string, now: Date, method = "GET"): Record<string, string> {
  const date = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = date.slice(0, 8);
  const region = config.region ?? DEFAULT_REGION;
  const headers: Record<string, string> = { host: config.endpoint, "x-amz-content-sha256": sha256(""), "x-amz-date": date };
  const names = Object.keys(headers).sort();
  const canonical = [method, path, query, names.map((n) => `${n}:${headers[n]}\n`).join(""), names.join(";"), sha256("")].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const key = [day, region, "s3", "aws4_request"].reduce<string | Buffer>((k, part) => hmac(k, part), `AWS4${config.secretKey}`);
  const signature = hmac(key, ["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join("\n")).toString("hex");
  const { host: _host, ...send } = headers;
  return { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

/** Every page of a listing of the bucket, as the XML it answers. */
async function listPages(config: BucketConfig, extra: Record<string, string>, request: typeof fetch, now: () => Date): Promise<string[]> {
  const pages: string[] = [];
  let token = "";
  do {
    const params: Record<string, string> = { "list-type": "2", ...extra, ...(token ? { "continuation-token": token } : {}) };
    const query = Object.keys(params).sort().map((k) => `${encode(k)}=${encode(params[k]!)}`).join("&");
    const path = `/${config.bucket}/`;
    const res = await request(`https://${config.endpoint}${path}?${query}`, { headers: signedHeaders(config, path, query, now()), signal: AbortSignal.timeout(30_000) });
    const body = await res.text();
    if (!res.ok) throw new Error(`The backup storage answered HTTP ${res.status} ${/<Code>([^<]*)/.exec(body)?.[1] ?? ""}`.trim());
    pages.push(body);
    token = /<IsTruncated>true</.test(body) ? (/<NextContinuationToken>([^<]*)</.exec(body)?.[1] ?? "") : "";
  } while (token);
  return pages;
}

/** Names of the folders right under a folder, which ends in a slash. */
export async function listFolders(config: BucketConfig, prefix: string, request: typeof fetch = fetch, now = () => new Date()): Promise<string[]> {
  const pages = await listPages(config, { delimiter: "/", prefix }, request, now);
  return pages.flatMap((body) => [...body.matchAll(/<CommonPrefixes>\s*<Prefix>([^<]*)<\/Prefix>/g)].map((m) => m[1]!.slice(prefix.length).replace(/\/$/, "")));
}

/** Every file under a folder, which ends in a slash, without the folder. */
export async function listKeys(config: BucketConfig, prefix: string, request: typeof fetch = fetch, now = () => new Date()): Promise<string[]> {
  const pages = await listPages(config, { prefix }, request, now);
  return pages.flatMap((body) => [...body.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]!.slice(prefix.length)));
}

/** When the newest file under a folder, which ends in a slash, was written; undefined when there is none. */
export async function listNewest(config: BucketConfig, prefix: string, request: typeof fetch = fetch, now = () => new Date()): Promise<Date | undefined> {
  const pages = await listPages(config, { prefix }, request, now);
  const times = pages.flatMap((body) => [...body.matchAll(/<LastModified>([^<]*)<\/LastModified>/g)].map((m) => Date.parse(m[1]!))).filter((t) => !Number.isNaN(t));
  return times.length ? new Date(Math.max(...times)) : undefined;
}

/** A new key takes a few seconds to work everywhere: it is tried until it reads the bucket. */
export async function waitForKey(config: BucketConfig, request: typeof fetch, sleep: (ms: number) => Promise<void>): Promise<void> {
  let last: unknown;
  for (let i = 0; i < 12; i++) {
    try {
      await listFolders(config, "", request);
      return;
    } catch (err) {
      last = err;
      await sleep(5_000);
    }
  }
  throw new Error(`The new key of bucket ${config.bucket} does not work after a minute: ${(last as Error).message}`);
}
