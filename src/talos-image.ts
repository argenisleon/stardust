/**
 * The Talos image of a Vultr cluster. Vultr downloads an ISO from an address it is given, and does not
 * follow redirects; since Image Factory 1.8 the factory answers that download with a redirect to a signed
 * address valid for an hour (seen on 2026-12-07: the ISO disappeared from Vultr 30 s after being asked
 * for). So the address is resolved here, before the plan, and given to OpenTofu as a variable.
 */

const FACTORY = "https://factory.talos.dev";
/** The schematic of every image stardust uses: Talos without extensions. */
export const SCHEMATIC = JSON.stringify({ customization: {} });
/** The OpenTofu variable that carries the resolved address of the ISO. */
export const VULTR_ISO_VAR = "vultr_iso_url";

/**
 * Where the ISO of that Talos version can be downloaded without a redirect, or undefined when the
 * factory serves it directly. Throws when the factory cannot be asked: the plan would fail later anyway.
 */
const factoryAsk = (request: typeof fetch, of: string) => async (url: string, init: RequestInit) => {
  try {
    return await request(url, { ...init, signal: AbortSignal.timeout(60_000) });
  } catch (err) {
    throw new Error(`Could not reach the Talos image factory (${FACTORY}) for the image of ${of}: ${(err as Error).message}`, { cause: err });
  }
};

/** The id the factory gives SCHEMATIC, which names its images. */
async function schematicId(ask: ReturnType<typeof factoryAsk>): Promise<string> {
  const made = await ask(`${FACTORY}/schematics`, { method: "POST", body: SCHEMATIC });
  // SAFETY: the factory answers a schematic with its id; anything else is refused below.
  const id = made.ok ? ((await made.json()) as { id?: string }).id : undefined;
  if (!id) throw new Error(`The Talos image factory did not accept the schematic (HTTP ${made.status}).`);
  return id;
}

/** Where the Google Cloud image of a Talos version is downloaded from, to be uploaded to a project once. */
export async function gcpImageUrl(talosVersion: string, request: typeof fetch = fetch): Promise<string> {
  return `${FACTORY}/image/${await schematicId(factoryAsk(request, "Google Cloud"))}/${talosVersion}/gcp-amd64.raw.tar.gz`;
}

export async function vultrIsoUrl(talosVersion: string, request: typeof fetch = fetch): Promise<string | undefined> {
  const ask = factoryAsk(request, "Vultr");
  const id = await schematicId(ask);
  const iso = await ask(`${FACTORY}/image/${id}/${talosVersion}/vultr-amd64.iso`, { method: "GET", redirect: "manual" });
  await iso.body?.cancel().catch(() => undefined);
  if (iso.status >= 300 && iso.status < 400) return iso.headers.get("location") ?? undefined;
  if (!iso.ok) throw new Error(`The Talos image factory has no Vultr image of Talos ${talosVersion} (HTTP ${iso.status}).`);
  return undefined;
}

/** The arguments `tofu plan` needs for the image, when the address had to be resolved. */
export async function vultrIsoArgs(talosVersion: string, request: typeof fetch = fetch): Promise<string[]> {
  const url = await vultrIsoUrl(talosVersion, request);
  return url ? ["-var", `${VULTR_ISO_VAR}=${url}`] : [];
}

/** What `tofu plan` needs for the Talos image of a provider: only Vultr downloads it from an address resolved now. */
export const imageArgs = async (provider: string, talosVersion: string): Promise<string[]> => (provider === "vultr" ? vultrIsoArgs(talosVersion) : []);

/** What to tell who reads a plan that creates the image from an address that expires. */
export const imageWarnings = (creates: string[], args: string[]): string[] =>
  creates.includes("vultr_iso_private.talos") && args.length
    ? ["Apply this plan within an hour: Vultr downloads the Talos image from an address that expires then. After that, apply refuses it: plan again."]
    : [];

/** The OpenTofu variable of the image, for the configurations that have a Vultr node. */
export const imageVariables = (providers: string[]): Record<string, unknown> =>
  providers.includes("vultr") ? { variable: { [VULTR_ISO_VAR]: { type: "string", default: "" } } } : {};

/**
 * What a node installs to its disk. Vultr boots the ISO and installs Talos from it: without the installer
 * of the same version, the provider's default one is used (seen on 2026-12-07: nodes on v1.14.0 with the
 * catalog at v1.14.7).
 */
export const installerOf = (provider: string): Record<string, string> =>
  provider === "vultr" ? { image: "${data.talos_image_factory_urls.vultr.urls.installer}" } : {};
