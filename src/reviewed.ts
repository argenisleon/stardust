import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { SpecError } from "./spec.js";

/**
 * Changes the MCP server makes to a running cluster go in two steps, like plan
 * and apply: a preview the user sees, which saves an id here, and the change,
 * which goes ahead only with that id, once, within 15 minutes, and only if what
 * it was computed from (the spec, the secrets files) is still the same.
 */

const VALID_MS = 15 * 60_000;

export interface Clock { now: () => number }
const realClock: Clock = { now: () => Date.now() };

const fileOf = (dir: string, kind: string) => path.join(dir, `review-${kind}.json`);
const digest = (inputs: unknown) => createHash("sha256").update(JSON.stringify(inputs)).digest("hex");

/** Saves a review of `kind` for these inputs and returns its id. */
export async function saveReview(dir: string, kind: string, inputs: unknown, clock: Clock = realClock): Promise<string> {
  const at = clock.now();
  const id = digest([kind, inputs, at]).slice(0, 16);
  await writeFile(fileOf(dir, kind), JSON.stringify({ id, at, inputs: digest(inputs) }));
  return id;
}

/** Uses the review with this id, or throws saying how to get a valid one. */
export async function takeReview(dir: string, kind: string, id: string, inputs: unknown, clock: Clock = realClock): Promise<void> {
  const tool = `${kind}_plan`;
  const saved = JSON.parse(await readFile(fileOf(dir, kind), "utf8").catch(() => "null")) as { id: string; at: number; inputs: string } | null;
  if (!saved || saved.id !== id) throw new SpecError(`That is not the id of the last ${tool} of this cluster. Run ${tool} again and show it to the user.`);
  if (clock.now() - saved.at > VALID_MS) throw new SpecError(`That ${tool} is more than 15 minutes old. Run it again and show it to the user.`);
  if (saved.inputs !== digest(inputs)) throw new SpecError(`What that ${tool} was made for changed since (the spec, its secrets files or the arguments). Run it again and show it to the user.`);
  await rm(fileOf(dir, kind), { force: true });
}
