import assert from "node:assert/strict";
import { test } from "node:test";
import { applyReviewed, type PlanSummary } from "../src/engine.js";

const summary = (create: string[] = [], update: string[] = []): PlanSummary => ({ planId: "x", create, update, replace: [], delete: [], warnings: [], expires: "2026-12-09T00:00:00.000Z" });
const stale = () => Promise.reject(new Error("tofu apply failed:\n\nError: Saved plan is stale\n"));

/** The steps of applyReviewed, recorded, with the plan that planning again gives. */
function fakes(again: PlanSummary, applies: (() => Promise<string>)[]) {
  const done: string[] = [];
  return {
    done,
    deps: {
      apply: () => { done.push("apply"); return applies.shift()!(); },
      reviewed: async () => summary(["digitalocean_droplet.web[\"2\"]"]),
      pause: async () => { done.push("pause"); return true; },
      replan: async () => { done.push("replan"); return again; },
      resume: async () => { done.push("resume"); },
    },
  };
}

test("a plan the autoscaler made stale is planned again and applied when it makes the same changes", async () => {
  const f = fakes(summary(["digitalocean_droplet.web[\"2\"]"]), [stale, async () => "Apply complete!"]);
  const out = await applyReviewed(f.deps);
  assert.match(out, /planned again with the same changes\.\nApply complete!/);
  // apply puts the autoscaler back afterwards (settle), not this.
  assert.deepEqual(f.done, ["apply", "pause", "replan", "apply"]);
});

test("when planning again gives other changes, nothing is applied and the autoscaler runs again", async () => {
  const f = fakes(summary(["digitalocean_droplet.web[\"2\"]"], ["digitalocean_firewall.peers"]), [stale]);
  await assert.rejects(applyReviewed(f.deps), /Run plan again and review it/);
  assert.deepEqual(f.done, ["apply", "pause", "replan", "resume"]);
});

test("any other failure of apply is not retried", async () => {
  const f = fakes(summary(), [() => Promise.reject(new Error("Error: 403 Forbidden"))]);
  await assert.rejects(applyReviewed(f.deps), /403/);
  assert.deepEqual(f.done, ["apply"]);
});
