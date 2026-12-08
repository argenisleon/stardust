import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDuration, numbered, once, planSteps, runPlan, stepTimes, type Step } from "../src/steps.js";

/** Steps that record when each starts and ends. `fails` throw; `gates` hold a step until released. */
function recorded(graph: Record<string, string[]>, opts: { fails?: string[]; held?: string[] } = {}) {
  const events: string[] = [];
  const release = new Map<string, () => void>();
  const steps: Step[] = Object.entries(graph).map(([id, needs]) => ({
    id, title: `Step ${id}`, needs,
    run: async () => {
      events.push(`start ${id}`);
      if (opts.held?.includes(id)) await new Promise<void>((r) => release.set(id, r));
      else await Promise.resolve();
      events.push(`end ${id}`);
      if (opts.fails?.includes(id)) throw new Error(`${id} broke\nits second line`);
      return [`${id} done`];
    },
  }));
  return { steps, events, release };
}

const status = (results: Awaited<ReturnType<typeof runPlan>>) => Object.fromEntries(results.map((r) => [r.step.id, r.status]));

test("the plan says what may run together, and keeps the order given", () => {
  const { steps } = recorded({ disks: [], certs: [], operator: ["certs"], db: ["operator", "disks"], redis: ["disks"], apps: ["db", "redis"] });
  const plan = planSteps(steps);
  assert.deepEqual(plan.steps.map((s) => s.id), ["disks", "certs", "operator", "db", "redis", "apps"]);
  assert.deepEqual(plan.stages.map((stage) => stage.map((s) => s.id)), [["disks", "certs"], ["operator", "redis"], ["db"], ["apps"]]);
  assert.deepEqual(planSteps([]), { steps: [], stages: [] });
  assert.deepEqual(numbered(steps.slice(0, 2)), ["  1. Step disks", "  2. Step certs"]);
});

test("a plan with a need that is no step, a name used twice or a circle is refused", () => {
  assert.throws(() => planSteps(recorded({ a: ["ghost"] }).steps), /Step 'a' needs 'ghost', which is not a step/);
  assert.throws(() => planSteps([...recorded({ a: [] }).steps, ...recorded({ a: [] }).steps]), /Two steps are called 'a'/);
  assert.throws(() => planSteps(recorded({ a: ["c"], b: ["a"], c: ["b"], free: [] }).steps), /in a circle.*: a, b, c\./);
  assert.throws(() => planSteps(recorded({ a: ["a"] }).steps), /in a circle/);
});

test("one at a time, the steps run in the order given", async () => {
  const { steps, events } = recorded({ disks: [], certs: [], operator: ["certs"], db: ["operator", "disks"] });
  const results = await runPlan(planSteps(steps));
  assert.deepEqual(events, ["start disks", "end disks", "start certs", "end certs", "start operator", "end operator", "start db", "end db"]);
  assert.deepEqual(results.flatMap((r) => r.lines), ["disks done", "certs done", "operator done", "db done"]);
});

test("given out of order, a step still waits for what it needs", async () => {
  const { steps, events } = recorded({ db: ["disks"], disks: [] });
  await runPlan(planSteps(steps));
  assert.deepEqual(events, ["start disks", "end disks", "start db", "end db"]);
});

test("several at once: a step starts only after every step it needs ended", async () => {
  const { steps, events, release } = recorded({ disks: [], certs: [], operator: ["certs"], db: ["operator", "disks"] }, { held: ["disks"] });
  const running = runPlan(planSteps(steps), { concurrency: 4 });
  await new Promise((r) => setTimeout(r, 5));
  // The operator went on while the disks were held; the database waits for both.
  assert.deepEqual(events, ["start disks", "start certs", "end certs", "start operator", "end operator"]);
  release.get("disks")!();
  const results = await running;
  assert.deepEqual(events.slice(5), ["end disks", "start db", "end db"]);
  // The lines come in the order of the plan, not in the order the steps ended.
  assert.deepEqual(results.map((r) => r.step.id), ["disks", "certs", "operator", "db"]);
});

test("no more steps at once than asked", async () => {
  const { steps, events } = recorded({ a: [], b: [], c: [] });
  await runPlan(planSteps(steps), { concurrency: 2 });
  assert.deepEqual(events.slice(0, 2), ["start a", "start b"]);
  assert.ok(events.indexOf("start c") > events.indexOf("end a"));
});

test("when a step fails, those running end, those that needed it are skipped and the rest go on", async () => {
  const { steps, events, release } = recorded(
    { disks: [], certs: [], operator: ["certs"], db: ["operator", "disks"], apps: ["db"], redis: ["disks"] },
    { fails: ["certs"], held: ["disks"] },
  );
  const running = runPlan(planSteps(steps), { concurrency: 4 });
  await new Promise((r) => setTimeout(r, 5));
  release.get("disks")!();
  const results = await running;
  assert.deepEqual(status(results), { disks: "done", certs: "failed", operator: "skipped", db: "skipped", apps: "skipped", redis: "done" });
  assert.ok(events.includes("end disks"), "the one running when it failed ended");
  assert.ok(!events.some((e) => /operator|db|apps/.test(e)), "nothing that needed it started");
  assert.match(results[1]!.error!.message, /^certs broke/);
});

test("told to stop at a failure, nothing more starts, needed or not", async () => {
  const { steps, events } = recorded({ disks: [], mysql: ["disks"], redis: ["disks"], apps: [] }, { fails: ["mysql"] });
  const results = await runPlan(planSteps(steps), { stopOnFailure: true });
  assert.deepEqual(status(results), { disks: "done", mysql: "failed", redis: "skipped", apps: "skipped" });
  assert.deepEqual(events, ["start disks", "end disks", "start mysql", "end mysql"]);
});

test("a step that throws at once, or something that is not an error, counts as failed", async () => {
  const steps: Step[] = [
    { id: "a", title: "A", needs: [], run: () => { throw new Error("at once"); } },
    { id: "b", title: "B", needs: [], run: () => Promise.reject("a text") },
  ];
  const results = await runPlan(planSteps(steps));
  assert.deepEqual(results.map((r) => r.error?.message), ["at once", "a text"]);
});

test("each step is timed, and the times say which failed", async () => {
  const clock = [0, 48_000, 48_000, 158_400, 158_400, 158_900];
  const { steps } = recorded({ disks: [], db: ["disks"], cache: [], apps: ["cache"] }, { fails: ["cache"] });
  const results = await runPlan(planSteps(steps), { now: () => clock.shift()! });
  assert.deepEqual(results.map((r) => r.ms), [48_000, 110_400, 500, 0]);
  assert.deepEqual(stepTimes(results), ["  Step disks: 48 s", "  Step db: 1 min 50 s", "  Step cache: failed after 1 s"]);
  assert.deepEqual([0, 59_400, 59_600, 3_600_000].map(formatDuration), ["0 s", "59 s", "1 min 0 s", "60 min 0 s"]);
});

test("what steps share is made once, by the first that asks", async () => {
  let made = 0;
  const shared = once(async () => ++made);
  assert.equal(made, 0, "not before a step asks");
  assert.deepEqual(await Promise.all([shared(), shared(), shared()]), [1, 1, 1]);
});
