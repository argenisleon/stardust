import { CATALOG, instanceFor, nodeMonthly } from "./catalog.js";
import { expandLbs, type Provider, type Spec } from "./spec.js";

export interface CostLine {
  item: string;
  provider: Provider;
  quantity: number;
  unitMonthly: number;
  monthly: number;
  currency: string;
}

export interface Estimate {
  asOf: string;
  lines: CostLine[];
  /** Monthly total per currency; providers bill in different currencies. */
  totals: Record<string, number>;
}

const round = (n: number) => Math.round(n * 100) / 100;

export function estimate(spec: Spec): Estimate {
  const lines: CostLine[] = [];
  const add = (item: string, provider: Provider, quantity: number, unitMonthly: number) => {
    if (quantity === 0) return;
    lines.push({
      item, provider, quantity, unitMonthly,
      monthly: round(quantity * unitMonthly),
      currency: CATALOG.providers[provider].currency,
    });
  };

  const groups = [{ name: "control plane", ...spec.controlPlane }, ...spec.pools.map((p) => ({ ...p, name: `pool ${p.name}` }))];
  for (const group of groups) {
    const instance = instanceFor(group.provider, group.size);
    add(`${group.name} (${group.size}: ${instance.type}, ${instance.vcpu} vCPU / ${instance.ramGb} GB)`, group.provider, group.count, nodeMonthly(group.provider, group.size, group.region));
  }
  for (const lb of expandLbs(spec)) {
    add(`load balancer ${lb.name}`, lb.provider, 1, CATALOG.providers[lb.provider].loadBalancer.monthly);
  }

  const totals: Record<string, number> = {};
  for (const line of lines) totals[line.currency] = round((totals[line.currency] ?? 0) + line.monthly);
  return { asOf: CATALOG.asOf, lines, totals };
}

export function formatEstimate(e: Estimate): string {
  const rows = e.lines.map((l) => `| ${l.item} | ${CATALOG.providers[l.provider].label} | ${l.quantity} | ${l.unitMonthly.toFixed(2)} | ${l.monthly.toFixed(2)} ${l.currency} |`);
  const totals = Object.entries(e.totals).map(([c, v]) => `${v.toFixed(2)} ${c}`).join(" + ") || "0";
  return [
    "| Item | Provider | Qty | Unit / month | Monthly |",
    "|---|---|---|---|---|",
    ...rows,
    "",
    `Estimated total: ${totals} per month (list prices as of ${e.asOf}; traffic, extra disks and taxes not included).`,
  ].join("\n");
}
