/**
 * The zone a witness answers (traffic/witness.ts), as stardust sends it to the
 * witness's server: records described, never Lua written by the sender. The
 * server turns them into PowerDNS records here, after checking every name,
 * address and path, so a key that can change the zone cannot run code there.
 *
 * Runs in the witness's server too: zoneChanges must stay self-contained,
 * because its source is copied there (server.ts).
 */

export interface DnsRecord {
  /** Host name inside the zone, without the final dot. */
  name: string;
  ttl: number;
  /** To the first group with an address that answers https://<name><path> with 200. */
  failover?: { path: string; groups: string[][] };
  /** Always these addresses. */
  a?: string[];
}

export interface DnsZone {
  /** Without the final dot. */
  zone: string;
  /** Host names of the nameservers of the zone, outside it. */
  nameservers: string[];
  records: DnsRecord[];
  /** Higher for each zone sent: a witness takes from another only a zone with a higher one. */
  serial?: number;
  /** Every witness of the zone, this one too: each asks the others for a newer zone every minute. */
  peers?: { url: string; ca: string }[];
}

/** The PowerDNS rrsets now in the zone, from its API (only what this needs). */
export interface CurrentRrset {
  name: string;
  type: string;
}

/**
 * The request that makes the zone in PowerDNS hold exactly these records:
 * POST to create it, or PATCH replacing the records given and deleting the
 * others stardust made. Throws on anything that is not a name, an IPv4
 * address or a plain path.
 */
export function zoneChanges(z: DnsZone, current: CurrentRrset[] | null): { method: string; path: string; body: unknown } {
  const host = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
  const ipv4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  const plainPath = /^\/[A-Za-z0-9._~/-]*$/;
  if (!host.test(z.zone)) throw new Error(`not a zone: ${z.zone}`);
  if (!z.nameservers.length || !z.nameservers.every((n) => host.test(n))) throw new Error("the nameservers must be host names");
  const zone = `${z.zone}.`;
  // Inner functions, so the source copied to the server stays whole.
  const allIpv4 = (list: string[] | undefined) => !!list?.length && list.every((ip) => ipv4.test(ip));
  const luaRecord = (name: string, failover: NonNullable<DnsRecord["failover"]>) => {
    if (!plainPath.test(failover.path)) throw new Error(`not a plain path: ${failover.path}`);
    if (!failover.groups.length || !failover.groups.every(allIpv4)) throw new Error(`the groups of ${name} must be IPv4 addresses`);
    const sets = failover.groups.map((g) => `{${g.map((ip) => `'${ip}'`).join(", ")}}`).join(", ");
    // Two failed checks in a row before an address counts as down; 5 seconds each.
    return `A "ifurlup('https://${name}${failover.path}', {${sets}}, {timeout=5, minimumFailures=2})"`;
  };
  const rrsets = z.records.map((r) => {
    if (r.name !== z.zone && !r.name.endsWith(`.${z.zone}`)) throw new Error(`${r.name} is not in ${z.zone}`);
    if (!host.test(r.name)) throw new Error(`not a host name: ${r.name}`);
    const ttl = Math.min(Math.max(Math.round(r.ttl), 5), 86400);
    if (r.failover) return { name: `${r.name}.`, type: "LUA", ttl, records: [luaRecord(r.name, r.failover)] };
    if (!allIpv4(r.a)) throw new Error(`the addresses of ${r.name} must be IPv4`);
    return { name: `${r.name}.`, type: "A", ttl, records: r.a! };
  });
  const asRecords = (list: string[]) => list.map((content) => ({ content, disabled: false }));
  const nameservers = z.nameservers.map((n) => `${n}.`);
  if (!current) {
    return {
      method: "POST",
      path: "/zones",
      body: { name: zone, kind: "Native", nameservers, rrsets: rrsets.map((r) => ({ ...r, records: asRecords(r.records) })) },
    };
  }
  const wanted = new Set(rrsets.map((r) => `${r.name} ${r.type}`));
  // A name moves between LUA and A on a failover: the other type goes away.
  const stale = current.filter((r) => (r.type === "LUA" || r.type === "A") && r.name !== zone && !wanted.has(`${r.name} ${r.type}`));
  return {
    method: "PATCH",
    path: `/zones/${zone}`,
    body: {
      rrsets: [
        ...stale.map((r) => ({ name: r.name, type: r.type, changetype: "DELETE" })),
        { name: zone, type: "NS", ttl: 3600, changetype: "REPLACE", records: asRecords(nameservers) },
        ...rrsets.map((r) => ({ ...r, changetype: "REPLACE", records: asRecords(r.records) })),
      ],
    },
  };
}
