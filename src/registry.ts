
/** Where the credentials that pull private images from ghcr.io are read from. */
export const REGISTRY_ENV = { userEnv: "STARDUST_REGISTRY_USER", tokenEnv: "STARDUST_REGISTRY_TOKEN" };
/** Asks a container registry which image a tag points to, the way a `docker pull` would. */

export interface ImageRef {
  registry: string;
  /** Without the registry: `owner/app`. */
  repository: string;
  tag?: string;
  digest?: string;
}

export interface RegistryAuth {
  username: string;
  password: string;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The registries an app may come from: where to ask for a token, and where
 * its API is. Only ghcr.io gets the registry token: a Docker Hub image must be
 * public, and the token of one registry is never sent to another.
 */
const REGISTRIES: Record<string, { token: string; service: string; api: string; private: boolean }> = {
  "ghcr.io": { token: "https://ghcr.io/token", service: "ghcr.io", api: "https://ghcr.io", private: true },
  "docker.io": { token: "https://auth.docker.io/token", service: "registry.docker.io", api: "https://registry-1.docker.io", private: false },
};

export function parseImage(image: string): ImageRef {
  const m = /^([^/]+)\/([^:@]+)(?::([^@]+))?(?:@(sha256:[0-9a-f]{64}))?$/.exec(image);
  if (!m) throw new Error(`'${image}' is not an image reference.`);
  return { registry: m[1]!, repository: m[2]!, ...(m[4] ? { digest: m[4] } : { tag: m[3] ?? "latest" }) };
}

/** The image without its tag, pinned to a digest. */
export const pinned = (ref: ImageRef, digest: string) => `${ref.registry}/${ref.repository}@${digest}`;

/** Every kind of manifest a tag may point to; without them the registry answers with the digest of a converted one. */
const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** The digest an image reference points to now. One with a digest is not looked up. */
export async function resolveDigest(image: string, auth?: RegistryAuth, fetchFn: Fetch = fetch): Promise<string> {
  const ref = parseImage(image);
  if (ref.digest) return ref.digest;
  const name = `${ref.registry}/${ref.repository}:${ref.tag}`;
  const registry = REGISTRIES[ref.registry];
  if (!registry) throw new Error(`${name}: only images in ${Object.keys(REGISTRIES).join(" and ")} can be deployed.`);
  if (!registry.private) auth = undefined;
  const signal = () => AbortSignal.timeout(20_000);
  const basic = auth ? { authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}` } : undefined;
  const tokenUrl = `${registry.token}?service=${registry.service}&scope=${encodeURIComponent(`repository:${ref.repository}:pull`)}`;
  const granted = await fetchFn(tokenUrl, { headers: basic, signal: signal() });
  if (!granted.ok) {
    throw new Error(`${name}: ${auth ? "the registry refused the token" : "the image is private or does not exist; a token is needed"} (HTTP ${granted.status}).`);
  }
  const { token } = (await granted.json()) as { token?: string };
  // HEAD: Docker Hub does not count it against its pull limits.
  const res = await fetchFn(`${registry.api}/v2/${ref.repository}/manifests/${ref.tag}`, {
    method: "HEAD", headers: { accept: ACCEPT, authorization: `Bearer ${token}` }, signal: signal(),
  });
  if (res.status === 404) throw new Error(`${name} does not exist yet. Push it first.`);
  if (res.status === 401 || res.status === 403) {
    throw new Error(`${name}: ${auth ? "the token may not read this image" : "the image is private or does not exist; a token is needed"} (HTTP ${res.status}).`);
  }
  const digest = res.headers.get("docker-content-digest");
  if (!res.ok || !digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${name}: the registry answered HTTP ${res.status} without a digest.`);
  return digest;
}

/** The secret Kubernetes pulls images with, which the deployer reads too. */
export function dockerConfig(registry: string, auth: RegistryAuth): string {
  return JSON.stringify({ auths: { [registry]: { username: auth.username, password: auth.password, auth: Buffer.from(`${auth.username}:${auth.password}`).toString("base64") } } });
}

export function authFromDockerConfig(text: string, registry: string): RegistryAuth | undefined {
  const entry = (JSON.parse(text) as { auths?: Record<string, { username?: string; password?: string; auth?: string }> }).auths?.[registry];
  if (!entry) return undefined;
  if (entry.username && entry.password) return { username: entry.username, password: entry.password };
  if (!entry.auth) return undefined;
  const decoded = Buffer.from(entry.auth, "base64").toString("utf8");
  const at = decoded.indexOf(":");
  return at < 0 ? undefined : { username: decoded.slice(0, at), password: decoded.slice(at + 1) };
}
