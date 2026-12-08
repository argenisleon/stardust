/**
 * Steps that need each other: the order they may run in, and running them.
 * It knows nothing of clusters or specs. What `apply` installs inside a
 * cluster is described with it in cluster-steps.ts.
 */

export interface Step {
  id: string;
  /** What it does, for who reviews the plan. */
  title: string;
  /** Ids of the steps that must have ended well before this one starts. */
  needs: string[];
  /** Does it, waiting until it is ready, and returns what to say of it. */
  run: () => Promise<string[]>;
}

export interface Plan<S extends Step = Step> {
  /** As they were given: the order they run in, one at a time. */
  steps: S[];
  /** What may run together: each stage only needs steps of the stages before it. */
  stages: S[][];
}

/** Checks the steps (ids, needs, circles) and says what may run together. Runs nothing. */
export function planSteps<S extends Step>(steps: S[]): Plan<S> {
  const ids = new Set<string>();
  for (const s of steps) {
    if (ids.has(s.id)) throw new Error(`Two steps are called '${s.id}'.`);
    ids.add(s.id);
  }
  for (const s of steps) {
    const unknown = s.needs.find((n) => !ids.has(n));
    if (unknown !== undefined) throw new Error(`Step '${s.id}' needs '${unknown}', which is not a step.`);
  }
  const placed = new Set<string>();
  const stages: S[][] = [];
  let left = steps;
  while (left.length) {
    const stage = left.filter((s) => s.needs.every((n) => placed.has(n)));
    if (!stage.length) throw new Error(`These steps need each other in a circle, or need one that does: ${left.map((s) => s.id).join(", ")}.`);
    for (const s of stage) placed.add(s.id);
    stages.push(stage);
    left = left.filter((s) => !placed.has(s.id));
  }
  return { steps, stages };
}

export interface StepResult<S extends Step = Step> {
  step: S;
  /** `skipped`: it never started, because a step it needs did not end well, or the run stopped. */
  status: "done" | "failed" | "skipped";
  /** How long it ran. */
  ms: number;
  lines: string[];
  error?: Error;
}

/** How many steps of a cluster run at once: they mostly wait on the cluster, not on this computer. */
export const AT_ONCE = 4;

export interface RunOptions {
  /** How many steps may run at once. One by default: in the order given. */
  concurrency?: number;
  /** After a failure, start nothing more, not even what did not need the step that failed. */
  stopOnFailure?: boolean;
  now?: () => number;
}

/**
 * Runs a plan. A step starts once every step it needs has ended well. When
 * one fails, those already running end, and those that needed it are skipped.
 * It never throws for a step: the results, in the order of the plan, say how each ended.
 */
export async function runPlan<S extends Step>(plan: Plan<S>, opts: RunOptions = {}): Promise<StepResult<S>[]> {
  const run = new Run(plan, opts.now ?? (() => performance.now()));
  const limit = Math.max(1, opts.concurrency ?? 1);
  for (;;) {
    run.skipBlocked();
    if (!(run.failed && opts.stopOnFailure)) run.startReady(limit);
    if (!run.running.size) break;
    await Promise.race(run.running.values());
  }
  // The run stopped before them.
  for (const s of run.waiting()) run.skip(s);
  return plan.steps.map((s) => run.results.get(s.id)!);
}

/** One run of a plan: what ended, what is running and what waits. */
class Run<S extends Step> {
  readonly results = new Map<string, StepResult<S>>();
  readonly running = new Map<string, Promise<void>>();
  failed = false;

  constructor(private readonly plan: Plan<S>, private readonly now: () => number) {}

  waiting(): S[] {
    return this.plan.steps.filter((s) => !this.results.has(s.id) && !this.running.has(s.id));
  }

  skip(step: S): void {
    this.results.set(step.id, { step, status: "skipped", ms: 0, lines: [] });
  }

  private ended(id: string): StepResult<S>["status"] | undefined {
    return this.results.get(id)?.status;
  }

  /** Skips those that need a step that did not end well, and those that need them. */
  skipBlocked(): void {
    const blocked = () => this.waiting().filter((s) => s.needs.some((n) => this.ended(n) === "failed" || this.ended(n) === "skipped"));
    for (let found = blocked(); found.length; found = blocked()) found.forEach((s) => this.skip(s));
  }

  /** Starts, in the order of the plan, those whose needs all ended well, up to the limit. */
  startReady(limit: number): void {
    for (const s of this.waiting()) {
      if (this.running.size >= limit) return;
      if (s.needs.every((n) => this.ended(n) === "done")) this.start(s);
    }
  }

  private start(step: S): void {
    const began = this.now();
    const end = (r: Pick<StepResult<S>, "status" | "lines" | "error">) => {
      this.running.delete(step.id);
      this.results.set(step.id, { step, ms: this.now() - began, ...r });
    };
    const fail = (err: unknown) => {
      this.failed = true;
      end({ status: "failed", lines: [], error: err instanceof Error ? err : new Error(String(err)) });
    };
    this.running.set(step.id, Promise.resolve().then(() => step.run()).then((lines) => end({ status: "done", lines }), fail));
  }
}

/** A promise made once, by the first that asks: what several steps share. */
export function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => (made ??= make());
}

/** The steps as a numbered list, in the order they run. */
export const numbered = (steps: Step[]): string[] => steps.map((s, i) => `  ${i + 1}. ${s.title}`);

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** How long each step that ran took, one line each. */
export const stepTimes = (results: StepResult[]): string[] =>
  results.filter((r) => r.status !== "skipped").map((r) => `  ${r.step.title}: ${r.status === "failed" ? "failed after " : ""}${formatDuration(r.ms)}`);
