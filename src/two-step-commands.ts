/**
 * CLI commands that the MCP does in two steps (a plan with an id, then the change): the CLI prints the plan and,
 * with --yes, makes the change right away with that id.
 */
import * as engine from "./engine.js";
import type { Spec } from "./spec.js";

const STEPS = {
  "power-on": { idLine: /Power-on id: (\w+)/, again: "Run it again with --yes to turn them on.", load: async () => {
    const m = await import("./power-on.js");
    return { preview: m.previewPowerOn, run: m.powerOn };
  } },
  "backups-remove": { idLine: /Removal id: (\w+)/, again: "Run it again with --yes to delete them.", load: async () => {
    const m = await import("./spaces-remove.js");
    return { preview: m.previewBackupsRemove, run: m.removeBackups };
  } },
} as const;

export async function twoStepCommand(command: keyof typeof STEPS, spec: Spec, yes: boolean): Promise<void> {
  const step = STEPS[command];
  const { preview, run } = await step.load();
  const dir = engine.workdir(spec);
  const text = await preview(spec, dir);
  console.log(text);
  const id = step.idLine.exec(text)?.[1];
  if (!id) return;
  console.log(yes ? await run(spec, dir, id) : step.again);
}
