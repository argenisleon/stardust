import { checkCredentials, type CheckResult, type Fetch } from "./check.js";
import { estimate, formatEstimate } from "./cost.js";
import { SpecError, type Spec } from "./spec.js";

/**
 * What `plan` does on its own before planning, so it does not depend on
 * whoever calls it remembering to: it tries the credentials, because a token
 * without a permission otherwise fails half way through apply, with machines
 * already created; and it says what the cluster costs, so the cost is in what
 * is approved.
 */

/** A check that could not be made (the provider did not answer) says nothing about the credential. */
const unknown = (r: CheckResult) => r.status === "failed" && r.detail.startsWith("Could not check it");

/** The credentials that would make apply fail: not set, refused, or without a permission. */
export const blocking = (results: CheckResult[]): CheckResult[] => results.filter((r) => r.status === "missing" || (r.status === "failed" && !unknown(r)));

const line = (r: CheckResult) => `${r.name}: ${r.status}. ${r.detail}`;

/** Why plan stops, or what it says of the credentials when it goes on. */
export function credentialsVerdict(results: CheckResult[]): { refusal?: string; lines: string[] } {
  const bad = blocking(results);
  if (bad.length) {
    return {
      lines: [],
      refusal: [
        `Not planned: ${bad.length} credential${bad.length > 1 ? "s" : ""} would make apply fail, some after it created machines:`,
        ...bad.map(line),
        "Fix them (credentials, then check) and plan again. To plan anyway, --skip-check (skipCheck: true in the MCP tool).",
      ].join("\n"),
    };
  }
  const notes = results.filter((r) => r.status !== "ok");
  return { lines: [`Credentials: ${results.length} tried, none would make apply fail.`, ...notes.map((r) => (unknown(r) ? `${r.name}: not tried. ${r.detail}` : line(r)))] };
}

/** Tries the credentials of the spec, as check does, and throws when one would make apply fail. */
export async function checkBeforePlan(spec: Spec, skip: boolean | undefined, env: Record<string, string | undefined> = process.env, request: Fetch = fetch): Promise<string[]> {
  if (skip) return ["Credentials: not tried (skip-check). A token without a permission fails during apply."];
  const verdict = credentialsVerdict(await checkCredentials(spec, env, request));
  if (verdict.refusal) throw new SpecError(verdict.refusal);
  return verdict.lines;
}

/** What the cluster of the spec costs each month, for the plan. */
export const costLines = (spec: Spec): string[] => ["Monthly cost of this cluster once applied:", formatEstimate(estimate(spec))];
