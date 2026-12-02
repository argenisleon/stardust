#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { estimate, formatEstimate } from "./cost.js";
import { toMermaid } from "./diagram.js";
import * as engine from "./engine.js";
import { lint } from "./lint.js";
import { scale } from "./scale.js";
import { parseSpec, SIZES, SpecError, stringifySpec, type Size, type Spec } from "./spec.js";

const USAGE = `stardust <command> <spec.yaml> [options]

Commands that only read the spec:
  validate   Check the spec and report risks
  diagram    Print the cluster as a Mermaid diagram
  cost       Estimate the monthly cost
  compile    Print the OpenTofu configuration (JSON)
  scale      Print the spec after scaling: --pool <name|controlPlane> [--count N] [--size small|medium|large] [--write]

Commands that run OpenTofu (provider tokens must be in the environment):
  plan       Save a plan and print its id and changes
  apply      Apply a saved plan: --plan-id <id>
`;

function check(spec: Spec): void {
  const findings = lint(spec);
  for (const f of findings) console.error(`${f.level}: ${f.message}`);
  if (findings.some((f) => f.level === "error")) throw new SpecError("The spec has errors; fix them first.");
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      pool: { type: "string" },
      count: { type: "string" },
      size: { type: "string" },
      write: { type: "boolean", default: false },
      "plan-id": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, file] = positionals;
  if (values.help || !command || !file) {
    console.log(USAGE);
    process.exitCode = command && file ? 0 : values.help ? 0 : 1;
    return;
  }
  const spec = parseSpec(await readFile(file, "utf8"));

  switch (command) {
    case "validate":
      check(spec);
      console.log(`Spec '${spec.name}' is valid.`);
      break;
    case "diagram":
      console.log(toMermaid(spec));
      break;
    case "cost":
      console.log(formatEstimate(estimate(spec)));
      break;
    case "compile":
      check(spec);
      console.log(JSON.stringify((await import("./compile.js")).compile(spec), null, 2));
      break;
    case "scale": {
      if (!values.pool) throw new SpecError("scale needs --pool <name|controlPlane>.");
      if (values.size && !SIZES.includes(values.size as Size)) throw new SpecError(`--size must be one of ${SIZES.join(", ")}.`);
      const result = scale(spec, {
        target: values.pool,
        count: values.count === undefined ? undefined : Number(values.count),
        size: values.size as Size | undefined,
      });
      for (const c of result.changes) console.error(`change: ${c}`);
      for (const w of result.warnings) console.error(`warning: ${w}`);
      const fmt = (t: Record<string, number>) => Object.entries(t).map(([c, v]) => `${v.toFixed(2)} ${c}`).join(" + ") || "0";
      console.error(`cost: ${fmt(result.before.totals)} → ${fmt(result.after.totals)} per month`);
      const text = stringifySpec(result.spec);
      if (values.write) await writeFile(file, text);
      else console.log(text);
      break;
    }
    case "plan": {
      check(spec);
      const summary = await engine.plan(spec, engine.workdir(spec));
      console.log(JSON.stringify(summary, null, 2));
      break;
    }
    case "apply":
      if (!values["plan-id"]) throw new SpecError("apply needs --plan-id <id> from a previous plan.");
      console.log(await engine.apply(engine.workdir(spec), values["plan-id"]));
      break;
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
}

main().catch((err: Error) => {
  console.error(err instanceof SpecError || err instanceof engine.EngineError ? err.message : err);
  process.exitCode = 1;
});
