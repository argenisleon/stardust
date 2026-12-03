#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { estimate, formatEstimate } from "./cost.js";
import { toMermaid } from "./diagram.js";
import * as engine from "./engine.js";
import { lint } from "./lint.js";
import { executeRollout, formatRollout, previewRollout, RolloutError } from "./rollout.js";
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
  plan       Save a plan and print its id and changes (first deployment)
  apply      Apply a saved plan: --plan-id <id>
  destroy    Delete every machine of the cluster: --yes (there is no undo)
  storage    Install volumes on DigitalOcean disks: --yes
  canine     Install Canine, which deploys GitHub repositories: --yes, optionally --email <address>
  canine-backup   Back up Canine's database now
  canine-restore  Replace Canine's database with a backup: --backup <name|latest> --yes
  restore-state  Recover the state from the copy on disk when the cluster is unreachable
  rollout    Change a running cluster while keeping it online. Prints the steps;
             add --run --rollout-id <id> to execute them (also needs kubectl).
             Options: --no-surge, --allow-control-plane-outage, --allow-disruption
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
      run: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },

      email: { type: "string" },
      backup: { type: "string" },
      "keep-volumes": { type: "boolean" },
      "delete-volumes": { type: "boolean" },
      "rollout-id": { type: "string" },
      "no-surge": { type: "boolean", default: false },
      "allow-control-plane-outage": { type: "boolean", default: false },
      "allow-disruption": { type: "boolean", default: false },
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
    case "destroy":
      if (!values.yes) throw new SpecError(`destroy deletes every machine of cluster '${spec.name}' and its data. Run it again with --yes to confirm.`);
      if (values["keep-volumes"] && values["delete-volumes"]) throw new SpecError("Choose --keep-volumes or --delete-volumes, not both.");
      console.log(await engine.destroy(engine.workdir(spec), values["keep-volumes"] ? "keep" : values["delete-volumes"] ? "delete" : undefined));
      break;
    case "storage": {
      const { installStorage, STORAGE, storageToken } = await import("./storage.js");
      storageToken(spec);
      if (!values.yes) {
        console.log(`Would install the DigitalOcean volume driver in cluster '${spec.name}', namespace ${STORAGE.namespace}.`);
        console.log(`${STORAGE.tokenEnv} would be kept in the cluster. It reaches every volume of the account, and Canine can read it.`);
        console.log("Run it again with --yes to install it.");
        break;
      }
      const dir = engine.workdir(spec);
      const applied = await engine.loadApplied(dir);
      if (!applied) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Run plan and apply first.`);
      console.log(await installStorage(applied, dir, (args, stdin) => engine.kubectl(dir, args, stdin)));
      break;
    }
    case "canine": {
      const { CANINE, canineWarnings, installCanine } = await import("./canine.js");
      if (!values.yes) {
        console.log(`Would install in cluster '${spec.name}': Traefik, cert-manager, PostgreSQL and Canine.`);
        console.log("Canine gets full access to the cluster, including the secrets in kube-system (OpenTofu state, provider token).");
        console.log(`Namespaces: ${[CANINE.ingressNamespace, "cert-manager", CANINE.dbNamespace, CANINE.namespace, CANINE.buildNamespace].join(", ")}.`);
        for (const w of canineWarnings(spec)) console.log(`warning: ${w}`);
        console.log("Run it again with --yes to install it. --email <address> is optional: it is sent to Let's Encrypt.");
        break;
      }
      const { backupConfig } = await import("./backup.js");
      const backup = backupConfig();
      const applied = await engine.loadApplied(engine.workdir(spec));
      if (!applied) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Run plan and apply first.`);
      console.log(await installCanine(applied, engine.workdir(spec), values.email, { log: (m) => console.error(m), backup }));
      break;
    }
    case "canine-backup":
    case "canine-restore": {
      const { backupNow, restoreBackup, restoreManifest } = await import("./backup.js");
      const run = (args: string[], stdin?: string) => engine.kubectl(engine.workdir(spec), args, stdin);
      if (command === "canine-backup") {
        console.log(await backupNow(run));
        break;
      }
      if (!values.backup) throw new SpecError("canine-restore needs --backup <name|latest>.");
      restoreManifest(values.backup);
      if (!values.yes) throw new SpecError(`canine-restore replaces everything in Canine's database in cluster '${spec.name}' with '${values.backup}'. Run it again with --yes to confirm.`);
      console.log(await restoreBackup(values.backup, run));
      break;
    }
    case "restore-state":
      await engine.restoreState(spec, engine.workdir(spec));
      console.log("State restored from the copy on disk. It now lives on disk until the next successful apply or rollout.");
      break;
    case "rollout": {
      check(spec);
      const dir = engine.workdir(spec);
      const options = { surge: !values["no-surge"], allowControlPlaneOutage: values["allow-control-plane-outage"] };
      const { plan: rollout } = await previewRollout(spec, dir, options);
      if (!values.run) {
        console.log(formatRollout(rollout));
        if (rollout.blockers.length) process.exitCode = 1;
        break;
      }
      if (rollout.id !== values["rollout-id"]) throw new SpecError(`--rollout-id does not match the current rollout (${rollout.id || "blocked"}). Review it again without --run.`);
      await executeRollout(spec, dir, rollout.id, (m) => console.error(m), { ...options, allowDisruption: values["allow-disruption"] });
      console.log("Rollout complete.");
      break;
    }
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
}

main().catch((err: Error) => {
  console.error(err instanceof SpecError || err instanceof engine.EngineError || err instanceof RolloutError ? err.message : err);
  process.exitCode = 1;
});
