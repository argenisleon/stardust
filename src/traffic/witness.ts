import type { Endpoint } from "../monitor/check.js";
import { SpecError } from "../spec.js";
import type { DnsZone } from "../witness/dns.js";
import { adminKey, type Witness } from "../witness/spec.js";
import type { Traffic } from "./index.js";
import type { Routes, Site } from "./routes.js";

/**
 * DNS in front of a main cluster and the one that stands by for it, answered
 * by witnesses (witness/), each in a provider of its own. Every witness holds
 * the same zone, and each checks the clusters by itself: a domain gets the
 * main cluster's address while it answers its health check over HTTPS with
 * 200, and the other one's when it does not.
 *
 * Unlike Cloudflare's proxy, visitors reach the clusters straight: a change
 * takes the TTL (30 seconds) plus what resolvers keep, the addresses of the
 * clusters are public, and the standby cluster must already hold a valid
 * certificate of each domain (standby.ts copies them from the main one).
 */

const DNS_TTL = 30;

export interface WitnessTarget {
  w: Witness;
  /** Its spec, for the messages. */
  file: string;
  endpoint: Endpoint;
}

/** The zone every witness answers, and its nameservers: one per witness. */
function zoneOf(targets: WitnessTarget[]): { zone: string; nameservers: string[] } {
  const without = targets.filter((t) => !t.w.dns);
  if (without.length) throw new SpecError(`Witness ${without.map((t) => `'${t.w.name}'`).join(", ")} answers no zone: add dns: { zone, nameserver } to ${without.map((t) => t.file).join(", ")}.`);
  const zones = [...new Set(targets.map((t) => t.w.dns!.zone))];
  if (zones.length > 1) throw new SpecError(`The witnesses answer different zones (${zones.join(", ")}): they must answer the same one.`);
  return { zone: zones[0]!, nameservers: targets.map((t) => t.w.dns!.nameserver) };
}

/** Health-checked records: each domain to the main cluster, and to the other when it does not answer. */
export function failoverZone(targets: WitnessTarget[], routes: Routes): DnsZone {
  const { zone, nameservers } = zoneOf(targets);
  const outside = routes.domains.filter((d) => d !== zone && !d.endsWith(`.${zone}`));
  if (outside.length) throw new SpecError(`${outside.join(", ")} ${outside.length > 1 ? "are" : "is"} not in zone ${zone}, which the witnesses answer: the domains of the apps must be in it.`);
  return {
    zone,
    nameservers,
    records: routes.domains.map((name) => ({
      name, ttl: DNS_TTL, failover: { path: routes.paths[name] ?? "/", groups: [[routes.main.address], [routes.standby.address]] },
    })),
  };
}

/** After a failover: every domain only to the new main cluster, whatever the old one answers. */
export function fixedZone(targets: WitnessTarget[], domains: string[], to: Site): DnsZone {
  const { zone, nameservers } = zoneOf(targets);
  return { zone, nameservers, records: domains.map((name) => ({ name, ttl: DNS_TTL, a: [to.address] })) };
}

/** What to set in the DNS of the parent zone, so resolvers ask the witnesses. */
export function delegation(targets: WitnessTarget[]): string[] {
  const { zone } = zoneOf(targets);
  return [
    `In the DNS of the zone above ${zone} (where it is managed today), once:`,
    ...targets.map((t) => `  ${zone} NS ${t.w.dns!.nameserver}`),
    ...targets.map((t) => `  ${t.w.dns!.nameserver} A ${new URL(t.endpoint.url).hostname}`),
    ...(targets.length === 1 ? ["Only one witness answers the zone: if it is lost, the domains stop resolving. Add a second, in another provider, to standby.traffic.witness."] : []),
  ];
}

/**
 * Sends the zone to every witness. Throws when none took it; names the ones
 * that did not when some did, as they keep their last zone.
 */
async function sendZone(targets: WitnessTarget[], zone: DnsZone, password: string, request: typeof fetch): Promise<string[]> {
  const failed: string[] = [];
  const sent: DnsZone = {
    ...zone,
    serial: await nextSerial(targets, password, request),
    // A witness's endpoint always has its certificate; only Cloudflare's has none.
    peers: targets.flatMap((t) => (t.endpoint.ca ? [{ url: t.endpoint.url, ca: t.endpoint.ca }] : [])),
  };
  for (const t of targets) {
    try {
      const res = await request(`${t.endpoint.url}/dns`, {
        method: "PUT",
        headers: { authorization: `Bearer ${adminKey(password)}`, "content-type": "application/json" },
        body: JSON.stringify(sent),
        tls: { ca: t.endpoint.ca },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 403) throw new Error("it has an admin key made from another STARDUST_BACKUP_PASSWORD");
      if (res.status === 409) throw new Error(`it answers no zone yet: apply ${t.file} again after adding dns to it`);
      if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    } catch (err) {
      failed.push(`'${t.w.name}' (${(err as Error).message})`);
    }
  }
  if (failed.length === targets.length) throw new SpecError(`No witness took the zone: ${failed.join("; ")}.`);
  return failed.length
    ? [`Witness ${failed.join(", ")} did not take the zone. Once it is back it takes it from the others within a minute; until then, if it answers, it answers the zone it had.`]
    : [];
}

/**
 * Higher than the serial of every witness that answers, and than the clock:
 * a witness takes from another only a zone with a higher serial, so the one
 * sent now must win even if this computer's clock is behind.
 */
async function nextSerial(targets: WitnessTarget[], password: string, request: typeof fetch): Promise<number> {
  const serials = await Promise.all(targets.map(async (t) => {
    try {
      const res = await request(`${t.endpoint.url}/dns`, {
        headers: { authorization: `Bearer ${adminKey(password)}` },
        tls: { ca: t.endpoint.ca },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return 0;
      // SAFETY: a witness answers GET /dns with the zone it stored, a DnsZone.
      const serial = ((await res.json()) as DnsZone).serial;
      return Number.isSafeInteger(serial) ? serial! : 0;
    } catch {
      return 0;
    }
  }));
  return Math.max(Date.now(), ...serials.map((s) => s + 1));
}

export function witnessTraffic(targets: WitnessTarget[], password: string, request: typeof fetch = fetch): Traffic {
  return {
    ensure: async (routes) => {
      const zone = failoverZone(targets, routes);
      const warnings = await sendZone(targets, zone, password, request);
      return [
        ...routes.domains.map((d) => `${d}: to '${routes.main.cluster}', and to '${routes.standby.cluster}' when '${routes.main.cluster}' does not answer ${routes.paths[d] ?? "/"} (DNS of ${targets.length} witness${targets.length > 1 ? "es" : ""}).`),
        ...warnings,
        ...delegation(targets),
      ];
    },
    switch: async (domains, to) => {
      const warnings = await sendZone(targets, fixedZone(targets, domains, to), password, request);
      return [...domains.map((d) => `${d}: only to '${to.cluster}'.`), ...warnings];
    },
  };
}
