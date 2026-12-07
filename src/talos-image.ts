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
export async function vultrIsoUrl(talosVersion: string, request: typeof fetch = fetch): Promise<string | undefined> {
  const ask = async (url: string, init: RequestInit) => {
    try {
      return await request(url, { ...init, signal: AbortSignal.timeout(60_000) });
    } catch (err) {
      throw new Error(`Could not reach the Talos image factory (${FACTORY}) for the image of Vultr: ${(err as Error).message}`, { cause: err });
    }
  };
  const made = await ask(`${FACTORY}/schematics`, { method: "POST", body: SCHEMATIC });
  // SAFETY: the factory answers a schematic with its id; anything else is refused below.
  const id = made.ok ? ((await made.json()) as { id?: string }).id : undefined;
  if (!id) throw new Error(`The Talos image factory did not accept the schematic (HTTP ${made.status}).`);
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
