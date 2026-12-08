#!/usr/bin/env -S bun --no-env-file
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { estimate, formatEstimate } from "./cost.js";
import { toMermaid } from "./diagram.js";
import * as engine from "./engine.js";
import type { Holder } from "./credentials.js";
import { takeInfisicalCredentials } from "./infisical.js";
import { lint } from "./lint.js";
import { executeRollout, formatRollout, previewRollout, RolloutError } from "./rollout.js";
import { scale } from "./scale.js";
import { parseSpec, SIZES, SpecError, stringifySpec, type Size, type Spec } from "./spec.js";

/** Commands that only read the spec or local files: they never need the credentials. */
const CREDENTIALS = new Set(["check", "credentials", "credentials-set", "credentials-unset"]);
const READ_ONLY = new Set(["status", "deploy-workflow", "validate", "diagram", "cost", "compile", "scale", "requirements", "apps-workflow", "secrets-set", "secrets-unset", "secrets-list", "credentials", "credentials-set", "credentials-unset"]);

const USAGE = `stardust <command> <spec.yaml> [options]

Commands that only read the spec:
  validate   Check the spec and report risks
  env-new    Write the spec of another environment (test, production) from this one, in a folder of its own:
             --name <new cluster> --folder <its folder> [--infisical-env <environment of its tokens>]
             [--domain <app>=<domain>[,<domain>...] ...]. Creates nothing in any provider (docs/ambientes.md)
  env-diff   Say how two environments differ: stardust env-diff <spec.yaml> <other spec.yaml>
  diagram    Print the cluster as a Mermaid diagram
  cost       Estimate the monthly cost
  requirements  List the tokens and keys the spec needs, what each must be allowed to do, and which are set
                or saved

Credentials kept encrypted on this machine, outside the repository (~/.stardust/credentials/<cluster>.enc,
password in STARDUST_SECRETS_PASSWORD). Variables in the environment win over them:
  credentials        Open a page on this computer to paste them, then wait until they are saved
  check              Try each one against its provider, only reading: valid, missing or extra permissions.
                     Also that the images of the apps exist, the Talos image the provider needs is
                     there, and OpenTofu and kubectl are installed
  credentials-set    Keep tokens: --env-file <plain .env> and/or NAME=value ... (NAME=value stays in the
                     shell history: prefer --env-file, then delete that file)
  credentials-unset  Forget them: NAME ...
  cloudflare-setup   Create the Cloudflare token and the R2 bucket and key of the backups that are not set, with
                     STARDUST_CLOUDFLARE_SETUP_TOKEN, and keep them: --yes (without it, says what it would create)
  spaces-setup       Create the Spaces bucket of the backups and a key limited to it, with
                     STARDUST_DO_SPACES_SETUP_TOKEN, and keep them: --yes (without it, says what it would create)
  gcp-setup          Prepare the Google Cloud project with your gcloud session: create it if missing
                     (--project <id>), link billing (--billing-account <id> if you have several), enable the
                     APIs, upload the Talos image, and create the service accounts with their roles and keys,
                     which are kept: --yes (without it, says what it would do)
  vultr-setup        Create the Vultr users and keys that are not set, with STARDUST_VULTR_SETUP_KEY, and allow
                     the addresses of the nodes in their Access Control (again after apply): --yes.
                     With a witness spec, its one user and key, allowing its adminCidrs
  compile    Print the OpenTofu configuration (JSON)
  scale      Print the spec after scaling: --pool <name|controlPlane> [--count N] [--size small|medium|large] [--write]

Commands that run OpenTofu (provider tokens in the environment or kept with credentials-set):
  plan       Save a plan and print its id, changes and monthly cost; --save-review <file> also writes what a
             workflow reviews. First tries what check tries and stops if something would make
             apply fail (--skip-check plans anyway)
  apply      Apply a saved plan, then install the platform and deploy the apps of the spec:
             --plan-id <id>, optionally --email <address>; or --reviewed <file of plan --save-review>
             to apply the saved plan only if it is the one reviewed. It refuses, unless told to:
             a plan that resizes, replaces or deletes running machines all at once (--allow-offline;
             rollout does it one node at a time), and deleting the databases of a cluster that lost
             a failover to copy them again from the one that took over (--replace-databases)
  deploy-workflow  Print the GitHub Actions workflow that plans each change of the spec in its pull request
                 and applies the reviewed plans, and save the access to the cluster in Infisical for it:
                 [--branch <branch>] [--environment <GitHub environment with reviewers>] (docs/ci.md)
  ci-door    In a workflow: --ip <address> opens the cluster's APIs to it for this run; --close closes them
  status     How the running cluster is now: nodes, apps, databases and the pods that are not well (only reads)
  power-on   Say which machines of the cluster are off in its provider; --yes turns them on
  destroy    Delete every machine of the cluster: --yes (there is no undo)
  backups-remove  After destroy: say what is in the Spaces bucket of the backups; --yes deletes it and its key
  platform   Only the platform section: volumes and databases that are missing: --yes
  storage    Install volumes on DigitalOcean disks: --yes
  apps       Only the apps: deploy them and delete the ones the spec no longer has: --yes, optionally --email <address>
  apps-workflow  Print the GitHub Actions workflow that builds an app: --name <app> [--branch <branch>]
                 [--context <folder of the app in its repository>] [--dockerfile <file>]
  secrets-set    Encrypt variables into the secrets file of an app: --app <app> (or --file <path>)
                 NAME=value ... and/or --env-file <plain .env> (needs STARDUST_SECRETS_PASSWORD)
  secrets-unset  Remove variables from it: --app <app> (or --file <path>) NAME ...
  secrets-list   Print the names it holds, never the values: --app <app> (or --file <path>)
  apps-env   Replace the secret variables of apps with a .env file and restart them:
             --name <app>[,<app>...] --env-file <file> [--database <name of a database of the cluster>] --yes
  postgres          Install PostgreSQL with continuous backups: --yes
  postgres-create   Create a database: --name <name> [--size <GiB>] [--instances N] --yes
  postgres-backup   Save a full copy of a database now: --name <name>
  postgres-backups  List the databases that can be recovered: [--from-cluster <name>]
  postgres-restore  Create another database from backups: --name <new> --from <name> [--at <moment>]
                    [--from-cluster <name>] [--size <GiB>] [--instances N] --yes
  postgres-replica  Create a read-only database that follows one of another cluster, from its backups:
                    --name <new> --from <name> --from-cluster <name> [--size <GiB>] [--instances N] --yes
                    With --sync --from-spec <file>, it also receives each change straight from the other
                    cluster, which confirms each commit only once this replica has it; run it again
                    every month to renew the certificate it copies (docs/postgresql.md)
  postgres-promote  Make a replica the main database, for when the other cluster is lost:
                    --name <name> --yes (there is no undo)
  mysql          Set up MySQL with a daily encrypted dump: --yes
  mysql-create   Create a MySQL database: --name <name> [--size <GiB>] --yes
  mysql-backup   Save a dump of a MySQL database now: --name <name>
  mysql-backups  List the dumps that can be loaded: [--from-cluster <name>]
  mysql-restore  Create another MySQL database from a dump: --name <new> --from <name> [--at <moment>]
                 [--from-cluster <name>] [--size <GiB>] --yes
  mysql-replica  Create a MySQL replica of a database of another cluster, which receives each change as it
                 happens and that the other waits for on each commit (docs/mysql.md):
                 --name <new> --from <name> --from-spec <file> [--size <GiB>] --yes
  mysql-promote  Make a MySQL replica the main database: --name <name> --yes (there is no undo)
  failover   Make the cluster that stands by (a pair or standby section) the main one, when the main
             cluster is lost or on purpose: promotes its databases, starts its apps and sends the
             visitors to it (docs/standby.md). With pair, no spec changes. --yes; there is no undo
  monitor    Watch from outside that the database replicas of this cluster stay in sync, and
             alert when they do not or when the cluster stops reporting (docs/monitor.md): --yes.
             From Cloudflare, or from a witness with monitor: { witness: <file> } in the spec.
             With --remove --yes, stop watching it
  witness    For a witness spec (docs/witness.md): a small machine on a third provider that the
             clusters report to. Without options, save a plan and print its cost; --plan-id <id>
             creates or changes it (a plan that deletes the volume of the metrics, only with
             --delete-metrics); --test sends a test alert; --remove --yes deletes it.
             With telemetry (docs/telemetria.md): --query <PromQL> reads the metrics; --open
             serves its Grafana on this computer
  cache      For a cache spec (docs/cache.md): the Talos image kept in the provider's account, so
             the clusters that name it (cache: <file>) do not upload one each. Without options,
             save a plan and print its cost; --plan-id <id> creates or changes it; --remove says
             what deleting it means, and --remove --yes deletes it. With registry in its spec,
             --fill <cluster spec> makes the registry fetch and keep every image the nodes of that
             running cluster hold, so a redeploy finds them there
  restore-state  Recover the state from the copy on disk when the cluster is unreachable
  rollout    Change a running cluster while keeping it online. Prints the steps;
             add --run --rollout-id <id> to execute them (also needs kubectl).
             Options: --no-surge, --allow-control-plane-outage, --allow-disruption

Team access through the gateway (docs/acceso-remoto.md); <file> is stardust-access.yaml at the root of the
repository of the specs, committed like them:
  access     list (default) | grant --name <who> --role <cluster>=<viewer|deployer|operator> ... [--days N]
             (* for every cluster; the token is printed once, only in a terminal) | revoke --name <who>
             | second-person --cluster <name or *> [--off]: there, who applies a plan through the
             gateway must be someone else than who made it
  gateway    stardust gateway <checkout of the repository>: serve the MCP tools over HTTP to people with a
             token, only the ones their role allows. [--branch <branch to follow>] [--port 8787]
             [--host 127.0.0.1] [--access <grants file, from the root>]. Serve it behind HTTPS
`;

function check(spec: Spec): void {
  const findings = lint(spec);
  for (const f of findings) console.error(`${f.level}: ${f.message}`);
  if (findings.some((f) => f.level === "error")) throw new SpecError("The spec has errors; fix them first.");
}

/** The witness has a spec of its own, not a cluster's (witness/). */
type WitnessValues = { "plan-id"?: string; "delete-metrics"?: boolean; remove?: boolean; yes?: boolean; test?: boolean; query?: string; open?: boolean; fill?: string };
type WitnessAction = (w: import("./witness/spec.js").Witness, file: string, values: WitnessValues, witness: typeof import("./witness/index.js")) => Promise<void>;

const removeWitness: WitnessAction = async (w, _file, values, witness) => {
  if (!values.yes) throw new SpecError(`This deletes witness '${w.name}': ${witness.removalNote(w)}. Run it again with --yes to confirm.`);
  console.log(await witness.destroyWitness(w));
};

const testWitness: WitnessAction = async (w, _file, _values, witness) => {
  const password = process.env.STARDUST_BACKUP_PASSWORD?.trim();
  if (!password) throw new SpecError("The test needs STARDUST_BACKUP_PASSWORD: the witness's key comes from it.");
  console.log(await witness.testWitness(w, password));
};

const backupPassword = (): string => {
  const password = process.env.STARDUST_BACKUP_PASSWORD?.trim();
  if (!password) throw new SpecError("Reading the telemetry needs STARDUST_BACKUP_PASSWORD: the key that reads it comes from it.");
  return password;
};

const queryWitness: WitnessAction = async (w, _file, values) => {
  const { queryTelemetry } = await import("./witness/telemetry-client.js");
  console.log(await queryTelemetry(w, backupPassword(), values.query!));
};

const openWitness: WitnessAction = async (w) => {
  const { openTelemetry } = await import("./witness/telemetry-client.js");
  const page = await openTelemetry(w, backupPassword());
  console.log(`Grafana of witness '${w.name}': ${page.url}
Open it in the browser; it stays open for 2 hours, or until Ctrl+C.`);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2 * 60 * 60_000);
    process.once("SIGINT", () => { clearTimeout(timer); resolve(); });
  });
  page.close();
};

const applyWitness: WitnessAction = async (w, file, values, witness) => {
  console.log(await witness.applyWitness(w, values["plan-id"] ?? "", { deleteMetrics: values["delete-metrics"] }));
  console.log(`Next, in the spec of each cluster: monitor: { witness: ${path.basename(file)} }, and stardust monitor <cluster spec> --yes.`);
  if (w.telemetry) console.log(`For its metrics: platform: { telemetry: { witness: ${path.basename(file)} } }, and stardust platform <cluster spec>.`);
};

const planWitness: WitnessAction = async (w, file, _values, witness) => {
  const plan = await witness.planWitness(w);
  console.log(JSON.stringify({ planId: plan.planId, create: plan.create, update: plan.update, replace: plan.replace, delete: plan.delete }, null, 2));
  for (const note of plan.notes) console.error(note);
  console.error(`Review it, then: stardust witness ${file} --plan-id ${plan.planId}`);
};

/** The first option given picks the action; with none, a plan. */
function witnessAction(values: WitnessValues): WitnessAction {
  const picks: [boolean, WitnessAction][] = [
    [!!values.remove, removeWitness], [!!values.test, testWitness], [!!values.query, queryWitness],
    [!!values.open, openWitness], [!!values["plan-id"], applyWitness],
  ];
  return picks.find(([given]) => given)?.[1] ?? planWitness;
}

/** The cache has a spec of its own too (cache/): a plan, its apply by id, and its removal. */
async function cacheCommand(file: string, values: WitnessValues): Promise<void> {
  const { parseCache } = await import("./cache/spec.js");
  const cache = await import("./cache/index.js");
  const c = parseCache(await readFile(file, "utf8"));
  // Its token may be kept with credentials-set, like a cluster's.
  await (await import("./credentials.js")).loadCredentials(c);
  const action = values.remove ? removeCache : values.fill ? fillFromCluster : values["plan-id"] ? applyCache : planCache;
  await action(c, file, values, cache);
}

type CacheAction = (c: import("./cache/spec.js").Cache, file: string, values: WitnessValues, cache: typeof import("./cache/index.js")) => Promise<void>;

const removeCache: CacheAction = async (c, _file, values, cache) => {
  if (values.yes) return console.log(await cache.destroyCache(c));
  console.log(`This deletes cache '${c.name}': the Talos images it keeps in ${c.provider}.`);
  for (const line of await cache.removalWarnings(c)) console.log(line);
  console.log("Run it again with --yes to confirm.");
};

/** `--fill <cluster spec>`: the registry fetches and keeps every image the nodes of that cluster hold. */
const fillFromCluster: CacheAction = async (c, _file, values, cache) => {
  const spec = parseSpec(await readFile(values.fill!, "utf8"));
  await (await import("./credentials.js")).loadCredentials(spec);
  const dir = engine.workdir(spec);
  if (!(await engine.loadApplied(dir))) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Run plan and apply first.`);
  const { fillCache } = await import("./cache/fill.js");
  const lines = await fillCache(await cache.mirrorOf(c), (args, stdin) => engine.kubectl(dir, args, stdin), (m) => console.error(m));
  console.log(lines.join("\n"));
};

const applyCache: CacheAction = async (c, file, values, cache) => {
  console.log(await cache.applyCache(c, values["plan-id"] ?? ""));
  console.log(`Next, in the spec of each cluster: cache: ${path.basename(file)}. It is used by the machines created from then on.`);
};

const planCache: CacheAction = async (c, file, _values, cache) => {
  const plan = await cache.planCache(c);
  console.log(JSON.stringify({ planId: plan.planId, create: plan.create, update: plan.update, replace: plan.replace, delete: plan.delete }, null, 2));
  for (const note of plan.notes) console.error(note);
  console.error(`Review it, then: stardust cache ${file} --plan-id ${plan.planId}`);
};

async function witnessCommand(file: string, values: WitnessValues): Promise<void> {
  const { parseWitness } = await import("./witness/spec.js");
  const w = parseWitness(await readFile(file, "utf8"));
  // Its token may be kept with credentials-set, like a cluster's.
  await (await import("./credentials.js")).loadCredentials(w);
  await witnessAction(values)(w, file, values, await import("./witness/index.js"));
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
      project: { type: "string" },
      "billing-account": { type: "string" },
      run: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },

      email: { type: "string" },
      name: { type: "string" },
      branch: { type: "string" },
      context: { type: "string" },
      dockerfile: { type: "string" },
      "env-file": { type: "string" },
      app: { type: "string" },
      file: { type: "string" },
      database: { type: "string" },
      instances: { type: "string" },
      from: { type: "string" },
      "from-cluster": { type: "string" },
      "from-spec": { type: "string" },
      sync: { type: "boolean", default: false },
      remove: { type: "boolean", default: false },
      test: { type: "boolean", default: false },
      query: { type: "string" },
      open: { type: "boolean", default: false },
      fill: { type: "string" },
      at: { type: "string" },
      "keep-volumes": { type: "boolean" },
      "delete-volumes": { type: "boolean" },
      "skip-check": { type: "boolean", default: false },
      "allow-offline": { type: "boolean", default: false },
      "replace-databases": { type: "boolean", default: false },
      "delete-metrics": { type: "boolean", default: false },
      "rollout-id": { type: "string" },
      "no-surge": { type: "boolean", default: false },
      "allow-control-plane-outage": { type: "boolean", default: false },
      "allow-disruption": { type: "boolean", default: false },
      "save-review": { type: "string" },
      reviewed: { type: "string" },
      ip: { type: "string" },
      close: { type: "boolean", default: false },
      "spec-path": { type: "string" },
      "stardust-ref": { type: "string" },
      environment: { type: "string" },
      folder: { type: "string" },
      "infisical-env": { type: "string" },
      domain: { type: "string", multiple: true },
      role: { type: "string", multiple: true },
      days: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      access: { type: "string" },
      cluster: { type: "string" },
      off: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, file] = positionals;
  if (values.help || !command || !file) {
    console.log(USAGE);
    process.exitCode = command && file ? 0 : values.help ? 0 : 1;
    return;
  }
  if (command === "witness") {
    await witnessCommand(file, values);
    return;
  }
  if (command === "cache") {
    await cacheCommand(file, values);
    return;
  }
  const access = await import("./access-commands.js");
  if (access.ACCESS_COMMANDS.has(command)) return access.runAccessCommand(command, file, positionals.slice(2), values);
  const environments = await import("./environments.js");
  if (environments.ENVIRONMENT_COMMANDS.has(command)) return environments.runEnvironmentCommand(command, file, positionals.slice(2), values);
  const text = await readFile(file, "utf8");
  const { isCacheText } = await import("./cache/spec.js");
  if ((/^witness:/m.test(text) || isCacheText(text)) && (command === "requirements" || command === "vultr-setup" || CREDENTIALS.has(command))) {
    const { parseHolder, requirementsOf } = await import("./credentials.js");
    const w = parseHolder(text);
    await takeInfisicalCredentials();
    if (command === "vultr-setup") {
      await (await import("./credentials.js")).loadCredentials(w);
      return vultrSetupCommand(w, file, Boolean(values.yes));
    }
    if (command === "requirements") {
      const { formatRequirements } = await import("./requirements.js");
      const { savedNames } = await import("./credentials.js");
      console.log(formatRequirements(requirementsOf(w), process.env, await savedNames(w)));
      return;
    }
    return credentialsCommand(command, w, positionals.slice(2), values["env-file"]);
  }
  const spec = parseSpec(text);
  // What is kept in Infisical for this cluster, in the environment its spec names: tokens, and the password of the secrets.
  await takeInfisicalCredentials(spec.credentials?.infisical);
  // Every command that reaches a provider or the cluster may need them.
  if (!READ_ONLY.has(command)) await (await import("./credentials.js")).loadCredentials(spec);
  const ci = await import("./ci-commands.js");
  if (ci.CI_COMMANDS.has(command)) return ci.runCiCommand(command, file, spec, values);
  const reviewedPlanId = await ci.beforeDeploy(command, spec, values);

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
    case "requirements": {
      const { formatRequirements, requirements } = await import("./requirements.js");
      console.log(formatRequirements(requirements(spec), process.env, await (await import("./credentials.js")).savedNames(spec)));
      break;
    }
    case "check":
    case "credentials":
    case "credentials-set":
    case "credentials-unset":
      await credentialsCommand(command, spec, positionals.slice(2), values["env-file"]);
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
      const planChecks = await import("./plan-checks.js");
      // Before anything is planned: a token that would fail half way through apply stops here.
      const tried = await planChecks.checkBeforePlan(spec, values["skip-check"]);
      // Before anything is planned: the cache it names must keep its image where its machines are.
      const cache = await (await import("./cache/index.js")).useCache(spec, path.dirname(path.resolve(file)), engine.workdir(spec));
      const pair = await import("./pair.js");
      // Of a pair: with the port of its databases open to the nodes of the other cluster (pair.ts).
      const summary = await engine.plan(await pair.openToPeer(spec, path.dirname(path.resolve(file))), engine.workdir(spec));
      if (cache) console.error(cache);
      console.log(JSON.stringify(summary, null, 2));
      await ci.afterPlan(spec, values);
      // Of a pair: whether apply would make it the main cluster or the standby, as both clusters are now.
      const role = await pair.planRole(spec, path.dirname(path.resolve(file)));
      for (const line of role.lines) console.error(line);
      const { describeClusterSteps } = await import("./cluster-steps.js");
      for (const line of describeClusterSteps(role.spec, await engine.loadApplied(engine.workdir(spec)))) console.error(line);
      // Before the machines are created, not after.
      (await import("./platform.js")).platformNeeds(role.spec);
      for (const line of [...tried, ...planChecks.costLines(spec)]) console.error(line);
      if (spec.apps?.length) console.error("Run apps without --yes to see the changes in the apps.");
      break;
    }
    case "apply": {
      const planId = values["plan-id"] ?? reviewedPlanId;
      if (!planId) throw new SpecError("apply needs --plan-id <id> from a previous plan.");
      const { registryAuthFor } = await import("./apps.js");
      const { applyWithApps } = await import("./cluster-steps.js");
      const result = await applyWithApps(engine.workdir(spec), planId, {
        email: values.email, auth: registryAuthFor(spec), log: (m) => console.error(m), baseDir: path.dirname(path.resolve(file)),
        allowOffline: values["allow-offline"], replaceDatabases: values["replace-databases"],
      });
      console.log(result.text);
      await ci.afterApply(spec);
      if (result.appsFailed) process.exitCode = 1;
      break;
    }
    case "power-on":
    case "backups-remove":
      await (await import("./two-step-commands.js")).twoStepCommand(command, spec, Boolean(values.yes));
      break;
    case "status":
      console.log(await (await import("./status.js")).clusterStatus(spec));
      break;
    case "destroy":
      if (!values.yes) throw new SpecError(`destroy deletes every machine of cluster '${spec.name}' and its data. Run it again with --yes to confirm.`);
      if (values["keep-volumes"] && values["delete-volumes"]) throw new SpecError("Choose --keep-volumes or --delete-volumes, not both.");
      console.log(await engine.destroy(engine.workdir(spec), values["keep-volumes"] ? "keep" : values["delete-volumes"] ? "delete" : undefined));
      break;
    case "platform": {
      const { applyPlatform, describePlatform, platformNeeds, platformPlan } = await import("./platform.js");
      // Of a pair that stands by: its databases of the pair are copies, which apply makes, not the platform.
      const pair = await import("./pair.js");
      const resolved = await pair.resolvePair(spec, path.dirname(path.resolve(file)));
      if (!describePlatform(resolved.spec).length) throw new SpecError("The spec has no platform section; see docs/apps.md.");
      platformNeeds(resolved.spec);
      for (const line of pair.describeRole(resolved)) console.error(line);
      if (!values.yes) {
        console.log(`Would install in cluster '${spec.name}' what is missing, in these steps, several at once when they do not need each other:`);
        for (const line of platformPlan(resolved.spec)) console.log(line);
        console.log("Databases that already exist keep their data and their disk, and none is ever deleted; a PostgreSQL one gets the instances of the spec, if they changed. Run it again with --yes to do it.");
        break;
      }
      const dir = engine.workdir(spec);
      const applied = await engine.loadApplied(dir);
      if (!applied) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Run plan and apply first.`);
      const lines = await applyPlatform(resolved.spec, (args, stdin) => engine.kubectl(dir, args, stdin), { dir, log: (m) => console.error(m), baseDir: path.dirname(path.resolve(file)) });
      await engine.saveAppliedSection(spec, dir, "platform");
      console.log(lines.join("\n"));
      break;
    }
    case "failover": {
      const ops = await import("./operations.js");
      const baseDir = path.dirname(path.resolve(file));
      if (!values.yes) {
        for (const line of await ops.describeFailover(spec, baseDir)) console.log(line);
        console.log("Run it again with --yes to do it.");
        break;
      }
      console.log(await ops.runFailover(spec, baseDir, (m) => console.error(m)));
      break;
    }
    case "cloudflare-setup":
      await cloudflareSetupCommand(spec, file, Boolean(values.yes));
      break;
    case "spaces-setup":
      await spacesSetupCommand(spec, file, Boolean(values.yes));
      break;
    case "vultr-setup":
      await vultrSetupCommand(spec, file, Boolean(values.yes));
      break;
    case "gcp-setup":
      await gcpSetupCommand(spec, file, Boolean(values.yes), { project: values.project, billingAccount: values["billing-account"] });
      break;
    case "monitor": {
      const ops = await import("./operations.js");
      const baseDir = path.dirname(path.resolve(file));
      const remove = Boolean(values.remove);
      if (!values.yes) {
        for (const line of await ops.describeMonitor(spec, baseDir, remove)) console.log(line);
        console.log("Run it again with --yes to do it.");
        break;
      }
      console.log(await ops.runMonitor(spec, baseDir, remove, (m) => console.error(m)));
      break;
    }
    case "storage": {
      const { installStorage, STORAGE, storageToken } = await import("./storage.js");
      storageToken(spec);
      if (!values.yes) {
        console.log(`Would install the volume driver of ${spec.provider} in cluster '${spec.name}', namespace ${STORAGE.namespace}.`);
        console.log(`${STORAGE.tokenEnv} would be kept in the cluster. It reaches every volume of the account.`);
        console.log("Run it again with --yes to install it.");
        break;
      }
      const dir = engine.workdir(spec);
      const applied = await engine.loadApplied(dir);
      if (!applied) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Run plan and apply first.`);
      console.log(await installStorage(applied, dir, (args, stdin) => engine.kubectl(dir, args, stdin)));
      break;
    }
    case "apps": {
      check(spec);
      const { deployApps, previewApps, registryAuthFromEnv } = await import("./apps.js");
      const auth = registryAuthFromEnv();
      const dir = engine.workdir(spec);
      if (!(await engine.loadApplied(dir))) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Run plan and apply first.`);
      const run = (args: string[], stdin?: string) => engine.kubectl(dir, args, stdin);
      if (!values.yes) {
        console.log(await previewApps(spec, run, { baseDir: path.dirname(path.resolve(file)) }));
        if (auth) console.log("The registry token would be kept in the cluster, where the apps' namespace can use it to pull images.");
        break;
      }
      // Of a pair that stands by, its apps without a port stay stopped (pair.ts).
      const { spec: asItIs } = await (await import("./pair.js")).resolvePair(spec, path.dirname(path.resolve(file)));
      console.log(await deployApps(asItIs, run, { email: values.email, auth, log: (m) => console.error(m), baseDir: path.dirname(path.resolve(file)) }));
      await engine.saveAppliedSection(spec, dir, "apps");
      break;
    }
    case "apps-workflow": {
      const { workflowFile, workflowFor } = await import("./apps.js");
      const app = (spec.apps ?? []).find((a) => a.name === values.name);
      if (!app) throw new SpecError(`apps-workflow needs --name with one of the apps of the spec: ${(spec.apps ?? []).map((a) => a.name).join(", ") || "it has none"}.`);
      console.error(`Save it as ${workflowFile(app.name, values.branch)} in the repository of the app, in the branch it builds.`);
      process.stdout.write(workflowFor(app, values.branch, values.context, values.dockerfile));
      break;
    }
    case "secrets-set":
    case "secrets-unset":
    case "secrets-list": {
      const sec = await import("./secrets.js");
      const target = values.file ?? (spec.apps ?? []).find((a) => a.name === values.app)?.secrets;
      if (!target) throw new SpecError(`${command} needs --app with an app that has secrets in the spec, or --file <path from the folder of the spec>.`);
      const secretsFile = path.resolve(path.dirname(path.resolve(file)), target);
      if (command === "secrets-list") {
        const text = await sec.readSecretsFile(secretsFile);
        if (text === undefined) throw new SpecError(`${target} does not exist yet. Create it with secrets-set.`);
        console.log(sec.secretNames(text, target).join("\n") || "It holds no variables.");
        break;
      }
      const pairs = positionals.slice(2);
      if (command === "secrets-set") {
        const set: Record<string, string> = {};
        if (values["env-file"]) Object.assign(set, (await import("./apps.js")).parseEnvFile(await readFile(values["env-file"], "utf8")));
        for (const pair of pairs) {
          const at = pair.indexOf("=");
          if (at < 1) throw new SpecError(`'${pair}' is not NAME=value.`);
          set[pair.slice(0, at)] = pair.slice(at + 1);
        }
        if (!Object.keys(set).length) throw new SpecError("secrets-set needs NAME=value after the spec, or --env-file <file>.");
        console.log(await sec.updateSecretsFile(secretsFile, sec.secretsPassword(), { set }));
      } else {
        if (!pairs.length) throw new SpecError("secrets-unset needs the NAMEs to remove after the spec.");
        console.log(await sec.updateSecretsFile(secretsFile, sec.secretsPassword(), { unset: pairs }));
      }
      console.log("The apps get it with apps --yes or apply; the ones that use it restart.");
      break;
    }
    case "apps-env": {
      const { parseEnvFile, databaseEnv, setAppEnv } = await import("./apps.js");
      const names = (values.name ?? "").split(",").map((n) => n.trim()).filter(Boolean);
      const known = (spec.apps ?? []).map((a) => a.name);
      if (!names.length || names.some((n) => !known.includes(n))) throw new SpecError(`apps-env needs --name with apps of the spec, separated by commas: ${known.join(", ") || "it has none"}.`);
      const declared = (spec.apps ?? []).filter((a) => names.includes(a.name) && (a.secrets || a.infisical || a.database));
      if (declared.length) throw new SpecError(`${declared.map((a) => a.name).join(", ")} take their variables from secrets, infisical or database in the spec, and apps would undo this. Use secrets-set.`);
      if (!values["env-file"]) throw new SpecError("apps-env needs --env-file <file> with KEY=value lines.");
      const vars = parseEnvFile(await readFile(values["env-file"], "utf8"));
      const dir = engine.workdir(spec);
      const run = (args: string[], stdin?: string) => engine.kubectl(dir, args, stdin);
      if (values.database) {
        const { POSTGRES } = await import("./postgres.js");
        const secret = await run(["get", "secret", `${values.database}-app`, "-n", POSTGRES.namespace, "--ignore-not-found", "-o", "json"]);
        if (!secret.trim()) throw new SpecError(`The cluster has no database '${values.database}'.`);
        // The database of the cluster wins over the one the file names.
        Object.assign(vars, databaseEnv(secret, POSTGRES.namespace));
      }
      if (!values.yes) {
        console.log(`Would replace the secret variables of ${names.join(", ")} with ${Object.keys(vars).length}: ${Object.keys(vars).sort().join(", ")}.`);
        console.log("Variables they had and the file does not are removed. The running apps restart, one replica at a time.");
        console.log("Run it again with --yes to do it.");
        break;
      }
      console.log(await setAppEnv(names, vars, run));
      break;
    }
    case "mysql":
    case "mysql-create":
    case "mysql-backup":
    case "mysql-backups":
    case "mysql-restore":
    case "mysql-replica":
    case "mysql-promote": {
      const my = await import("./mysql.js");
      const { backupConfig } = await import("./backup.js");
      const dir = engine.workdir(spec);
      const run = (args: string[], stdin?: string) => engine.kubectl(dir, args, stdin);
      const opts = { log: (m: string) => console.error(m) };
      const config = () => {
        const found = backupConfig();
        if (!found) throw new SpecError("MySQL needs the STARDUST_BACKUP_ variables for its dumps; see docs/mysql.md.");
        return found;
      };
      if (command === "mysql-backups") {
        const found = await my.listDumps(config(), values["from-cluster"] ?? spec.name);
        console.log(found.length ? found.join("\n") : "There are none.");
        break;
      }
      if (command === "mysql") {
        const backup = config();
        if (!values.yes) {
          console.log(`Would keep in cluster '${spec.name}' the key of the backup storage and a key made from STARDUST_BACKUP_PASSWORD, to dump MySQL databases.`);
          console.log("Run it again with --yes to do it.");
          break;
        }
        console.log(await my.installMysql(spec, backup, run));
        break;
      }
      if (!values.name) throw new SpecError(`${command} needs --name <name>.`);
      if (command === "mysql-backup") {
        console.log(await my.backupDatabase(values.name, run));
        break;
      }
      if (command === "mysql-promote") {
        if (!values.yes) throw new SpecError(`mysql-promote makes replica '${values.name}' of cluster '${spec.name}' accept writes and stop following the other database, which must not be used again. There is no undo. Run it again with --yes to confirm.`);
        const { mysqlPromote } = await import("./mysql-sync.js");
        console.log(await mysqlPromote(values.name, run));
        break;
      }
      if (command === "mysql-replica") {
        if (!values["from-spec"] || !values.from) throw new SpecError("mysql-replica needs --from <name> and --from-spec <file>, the spec of the cluster that has the database: it changes that cluster too.");
        const size = values.size === undefined ? 10 : Number(values.size);
        if (!values.yes) {
          console.log(`Would create MySQL replica '${values.name}' in cluster '${spec.name}' of '${values.from}' of the cluster of ${values["from-spec"]}, with a disk of ${size} GiB, about ${(size * my.MYSQL.usdPerGib).toFixed(2)} USD per month.`);
          console.log("It also turns on, without a restart, change identities and semi-synchronous commits in that database. Run it again with --yes to do it.");
          break;
        }
        const { mysqlSyncReplica } = await import("./mysql-sync.js");
        const other = parseSpec(await readFile(values["from-spec"], "utf8"));
        const otherDir = engine.workdir(other);
        const otherApplied = await engine.loadApplied(otherDir);
        if (!otherApplied) throw new SpecError(`Cluster '${other.name}' is not deployed from here. Run this where its plan and apply were run.`);
        const peer = { spec: other, applied: otherApplied, addresses: await engine.nodeAddresses(otherDir), run: (args: string[], stdin?: string) => engine.kubectl(otherDir, args, stdin) };
        console.log(await mysqlSyncReplica(spec, { name: values.name, size, from: values.from }, run, peer, await engine.nodeAddresses(dir), opts));
        break;
      }
      const db = { name: values.name, size: values.size === undefined ? 10 : Number(values.size) };
      my.checkDatabase(db);
      if (command === "mysql-restore" && !values.from) throw new SpecError("mysql-restore needs --from <name>; see mysql-backups.");
      if (!values.yes) {
        console.log(`Would create MySQL database '${db.name}' in cluster '${spec.name}': 1 instance with a disk of ${db.size} GiB, about ${(db.size * my.MYSQL.usdPerGib).toFixed(2)} USD per month.`);
        console.log("Run it again with --yes to create it.");
        break;
      }
      console.log(command === "mysql-create"
        ? await my.createDatabase(db, run, opts)
        : await my.restoreDatabase(spec, config(), { ...db, from: values.from!, fromCluster: values["from-cluster"], at: values.at }, run, opts));
      break;
    }
    case "postgres":
    case "postgres-create":
    case "postgres-backup":
    case "postgres-backups":
    case "postgres-restore":
    case "postgres-replica":
    case "postgres-promote": {
      const pg = await import("./postgres.js");
      const { backupConfig } = await import("./backup.js");
      const dir = engine.workdir(spec);
      const run = (args: string[], stdin?: string) => engine.kubectl(dir, args, stdin);
      const opts = { log: (m: string) => console.error(m) };
      const config = () => {
        const found = backupConfig();
        if (!found) throw new SpecError("The databases need the STARDUST_BACKUP_ variables; see docs/postgresql.md.");
        return found;
      };
      const applied = async () => {
        const found = await engine.loadApplied(dir);
        if (!found) throw new SpecError(`Cluster '${spec.name}' is not deployed from here. Run plan and apply first.`);
        return found;
      };
      if (command === "postgres-backups") {
        const found = await pg.listArchives(config(), values["from-cluster"] ?? spec.name);
        console.log(found.length ? found.join("\n") : "There are none.");
        break;
      }
      if (command === "postgres") {
        const backup = config();
        if (!values.yes) {
          console.log(`Would install CloudNativePG and its backups plugin in cluster '${spec.name}', and cert-manager if it is missing.`);
          console.log("The key of the backup storage and a key made from STARDUST_BACKUP_PASSWORD would be kept in the cluster.");
          console.log("Run it again with --yes to install it.");
          break;
        }
        console.log(await pg.installPostgres(await applied(), backup, run, opts));
        break;
      }
      if (!values.name) throw new SpecError(`${command} needs --name <name>.`);
      if (command === "postgres-backup") {
        console.log(await pg.backupDatabase(values.name, run));
        break;
      }
      if (command === "postgres-promote") {
        if (!values.yes) throw new SpecError(`postgres-promote makes replica '${values.name}' of cluster '${spec.name}' accept writes and stop following the other database, which must not be used again. There is no undo. Run it again with --yes to confirm.`);
        console.log(await pg.promoteDatabase(values.name, run, opts));
        break;
      }
      const number = (value: string | undefined, fallback: number) => (value === undefined ? fallback : Number(value));
      const db = { name: values.name, size: number(values.size, 10), instances: number(values.instances, 2) };
      pg.checkDatabase(spec, db);
      if (command !== "postgres-create" && !values.from) throw new SpecError(`${command} needs --from <name>; see postgres-backups.`);
      if (command === "postgres-replica" && values.sync) {
        if (!values["from-spec"]) throw new SpecError("postgres-replica --sync needs --from-spec <file>, the spec of the cluster that has the database: it changes that cluster too.");
        values["from-cluster"] ??= parseSpec(await readFile(values["from-spec"], "utf8")).name;
      }
      if (command === "postgres-replica" && !values["from-cluster"]) throw new SpecError("postgres-replica needs --from-cluster <name>, the cluster that has the database.");
      if (!values.yes) {
        console.log(`Would create ${command === "postgres-replica" ? "read-only replica" : "database"} '${db.name}' in cluster '${spec.name}': ${db.instances} instance(s) with a disk of ${db.size} GiB each, about ${(db.size * db.instances * pg.POSTGRES.usdPerGib).toFixed(2)} USD per month.`);
        console.log("Run it again with --yes to create it.");
        break;
      }
      const source = { ...db, from: values.from!, fromCluster: values["from-cluster"] };
      if (command === "postgres-replica" && values.sync) {
        const other = parseSpec(await readFile(values["from-spec"]!, "utf8"));
        const otherDir = engine.workdir(other);
        const otherApplied = await engine.loadApplied(otherDir);
        if (!otherApplied) throw new SpecError(`Cluster '${other.name}' is not deployed from here. Run this where its plan and apply were run.`);
        const peer = { spec: other, applied: otherApplied, addresses: await engine.nodeAddresses(otherDir), run: (args: string[], stdin?: string) => engine.kubectl(otherDir, args, stdin) };
        console.log(await pg.syncReplica(await applied(), config(), source, run, peer, await engine.nodeAddresses(dir), opts));
        break;
      }
      console.log(command === "postgres-create"
        ? await pg.createDatabase(await applied(), db, run, opts)
        : command === "postgres-replica"
          ? await pg.replicateDatabase(await applied(), config(), source, run, opts)
          : await pg.restoreDatabase(await applied(), config(), { ...source, at: values.at }, run, opts));
      break;
    }
    case "restore-state":
      console.log(await (await import("./operations.js")).runStateRestore(spec));
      break;
    case "rollout": {
      check(spec);
      const dir = engine.workdir(spec);
      const options = { surge: !values["no-surge"], allowControlPlaneOutage: values["allow-control-plane-outage"] };
      // New machines boot from the image of the cache it names: it must keep it where they are.
      const cache = await (await import("./cache/index.js")).useCache(spec, path.dirname(path.resolve(file)), dir);
      if (cache) console.error(cache);
      // Of a pair: with the port of its databases open to the nodes of the other cluster (pair.ts).
      const target = await (await import("./pair.js")).openToPeer(spec, path.dirname(path.resolve(file)));
      const { plan: rollout } = await previewRollout(target, dir, options);
      if (!values.run) {
        console.log(formatRollout(rollout));
        if (rollout.blockers.length) process.exitCode = 1;
        break;
      }
      if (rollout.id !== values["rollout-id"]) throw new SpecError(`--rollout-id does not match the current rollout (${rollout.id || "blocked"}). Review it again without --run.`);
      await executeRollout(target, dir, rollout.id, (m) => console.error(m), { ...options, allowDisruption: values["allow-disruption"] });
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

/** check, credentials, credentials-set and credentials-unset: the tokens of the cluster. */
/** What a setup command needs: what it would do, and doing it. */
interface Setup {
  describe: () => Promise<string[]>;
  run: () => Promise<{ values: Record<string, string>; lines: string[] }>;
}

/** Cloudflare, Spaces and Vultr setup: without --yes says what it would do; with it, does it and keeps the new credentials. */
async function setupCommand(spec: Holder, file: string, yes: boolean, setup: Setup): Promise<void> {
  const keep = (await import("./credentials.js")).newCredentialsKeeper(spec, path.dirname(path.resolve(file)));
  if (!yes) {
    for (const line of await setup.describe()) console.log(line);
    console.log(`New credentials would be kept in ${keep.where}. Run it again with --yes to do it.`);
    return;
  }
  const { values, lines } = await setup.run();
  for (const line of lines) console.log(line);
  if (Object.keys(values).length) console.log(await keep.save(values));
}

async function cloudflareSetupCommand(spec: Spec, file: string, yes: boolean): Promise<void> {
  const cf = await import("./cloudflare-setup.js");
  await setupCommand(spec, file, yes, { describe: async () => cf.describeSetup(spec, await cf.planSetup(spec)), run: () => cf.runSetup(spec) });
}

async function spacesSetupCommand(spec: Spec, file: string, yes: boolean): Promise<void> {
  const sp = await import("./spaces-setup.js");
  const dir = engine.workdir(spec);
  await setupCommand(spec, file, yes, { describe: async () => sp.describeSpacesSetup(spec, await sp.planSpacesSetup(spec, dir)), run: () => sp.runSpacesSetup(spec, dir) });
}

async function gcpSetupCommand(spec: Spec, file: string, yes: boolean, given: { project?: string; billingAccount?: string }): Promise<void> {
  const g = await import("./gcp-setup.js");
  const dir = engine.workdir(spec);
  await setupCommand(spec, file, yes, { describe: async () => g.describeGcpSetup(spec, await g.planGcpSetup(spec, dir, given)), run: () => g.runGcpSetup(spec, dir, given) });
}

async function vultrSetupCommand(spec: Holder, file: string, yes: boolean): Promise<void> {
  const v = await import("./vultr-setup.js");
  const nodes = v.holderNodes(spec);
  await setupCommand(spec, file, yes, { describe: async () => v.describeVultrSetup(spec, await v.planVultrSetup(spec, process.env, fetch, nodes)), run: () => v.runVultrSetup(spec, process.env, fetch, nodes) });
}

async function credentialsCommand(command: string, spec: Holder, pairs: string[], envFile: string | undefined): Promise<void> {
  const creds = await import("./credentials.js");
  if (command === "credentials") return openCredentialsPage(spec);
  if (command === "check") return checkCommand(spec);
  if (command === "credentials-unset") {
    if (!pairs.length) throw new SpecError("credentials-unset needs the NAMEs to forget after the spec.");
    console.log(await creds.changeCredentials(spec, { unset: pairs }));
    return;
  }
  const set: Record<string, string> = envFile ? (await import("./apps.js")).parseEnvFile(await readFile(envFile, "utf8")) : {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) throw new SpecError(`'${pair}' is not NAME=value.`);
    set[pair.slice(0, at)] = pair.slice(at + 1);
  }
  if (!Object.keys(set).length) throw new SpecError("credentials-set needs --env-file <file> or NAME=value after the spec.");
  console.log(await creds.changeCredentials(spec, { set }));
}

/** Opens the page in the browser and waits until the tokens are saved or it expires. */
async function openCredentialsPage(spec: Holder): Promise<void> {
  const { startCredentialsPage } = await import("./credentials-page.js");
  const page = await startCredentialsPage(spec);
  console.log(`Open this page to enter the credentials of '${spec.name}' (only on this computer, for 10 minutes):
${page.url}`);
  const { spawn } = await import("node:child_process");
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", page.url]] : [process.platform === "darwin" ? "open" : "xdg-open", [page.url]];
  spawn(cmd as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
  const names = await page.done;
  console.log(names.length ? `Saved: ${names.join(", ")}.` : "The page expired; nothing was saved.");
  if (!names.length) process.exitCode = 1;
}

/** Tries each credential against its provider; fails the command if any would make the deployment fail. */
async function checkCommand(spec: Holder): Promise<void> {
  const { formatChecks } = await import("./check.js");
  const { checkEverything } = await import("./preflight.js");
  await (await import("./credentials.js")).loadCredentials(spec);
  const results = await checkEverything(spec);
  console.log(formatChecks(results));
  if (results.some((r) => r.status === "failed" || r.status === "missing")) process.exitCode = 1;
}
