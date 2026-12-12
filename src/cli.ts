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
import { executeRollout, formatRollout, prepareRollout, RolloutError } from "./rollout.js";
import { scale } from "./scale.js";
import { parseSpec, SIZES, SpecError, stringifySpec, type Size, type Spec } from "./spec.js";

/** Commands that only read the spec or local files: they never need the credentials. */
const CREDENTIALS = new Set(["check", "credentials", "credentials-set", "credentials-unset"]);
const READ_ONLY = new Set(["status", "logs", "deploy-workflow", "validate", "diagram", "cost", "compile", "scale", "requirements", "apps-workflow", "secrets-set", "secrets-unset", "secrets-list", "credentials", "credentials-set", "credentials-unset"]);

const USAGE = `stardust <command> <spec.yaml> [options]

What this computer deployed:
  list       stardust list [<folder> ...] [--offline]: every cluster, witness and cache deployed from here, from
             the list apply keeps in ~/.stardust/inventory.json; whether each answers and is still in its
             provider, what it costs a month, and what stardust made in the providers that is in no entry
             (left over, still billing). Folders add what was deployed from them before the list existed.
             Only reads (docs/inventory.md)

Commands that only read the spec:
  validate   Check the spec and report risks
  env-new    Write the spec of another environment (test, production) from this one, in a folder of its own:
             --name <new cluster> --folder <its folder> [--infisical-env <environment of its tokens>]
             [--domain <app>=<domain>[,<domain>...] ...]. Creates nothing in any provider (docs/environments.md)
  env-diff   Say how two environments differ: stardust env-diff <spec.yaml> <other spec.yaml>
  diagram    Print the cluster as a Mermaid diagram
  map        Print the map of the whole deployment as a Mermaid diagram: stardust map <spec.yaml> [<spec.yaml>...]
             follows the specs they point to (pair, standby, witnesses, cache). [--detail overview|full]
             [--live: what the clusters deployed from here say, only reading] [--json: the graph]
             [--external "<name>=<app>,<app>" ...: something the apps use that stardust does not run]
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
             apply fail (--skip-check plans anyway). A cold standby (standby with cold: true) is only
             planned with --activate: its apply then stops the main cluster's apps if it answers,
             restores the databases from its newest backups and sends the visitors here (docs/cold-standby.md)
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
  status     How the running cluster is now: nodes, apps, databases and the pods that are not well (only reads).
             status, drift and logs take the cluster's name instead of its spec file: stardust status shop
  drift      What changed in the provider's account outside stardust since the last apply (only reads)
  logs       The logs of an app, merged in time order with secrets hidden: live from its pods, or from the
             witness that keeps the cluster's logs when the cluster does not answer, its pods are gone or
             newer than the window, or --since is over 1h: --app <app, database, Redis or deployer>
             [--lines N] [--since 15m|6h|7d] [--errors] [--grep <text>] [--previous]
             [--source auto|live|witness] (only reads; docs/apps.md)
  power-on   Say which machines of the cluster are off in its provider; --yes turns them on
  destroy    Delete every machine of the cluster: --yes (there is no undo)
  backups-remove  After destroy: say what is in the Spaces bucket of the backups; --yes deletes it and its key
  platform   Only the platform section: volumes, databases and Convex that are missing: --yes, optionally --email <address> for a published Convex
  apps       Only the apps: deploy them and delete the ones the spec no longer has: --yes, optionally --email <address>
  apps-workflow  Print the GitHub Actions workflow that builds an app: --name <app> [--branch <branch>]
                 [--context <folder of the app in its repository>] [--dockerfile <file>]
  secrets-set    Encrypt variables into the secrets file of an app: --app <app> (or --file <path>)
                 NAME=value ... and/or --env-file <plain .env> (needs STARDUST_SECRETS_PASSWORD)
  secrets-unset  Remove variables from it: --app <app> (or --file <path>) NAME ...
  secrets-list   Print the names it holds, never the values: --app <app> (or --file <path>)
  postgres-backup   Save a full copy of a database now: --name <name>
  postgres-backups  List the databases that can be recovered: [--from-cluster <name>]
  postgres-restore  Create another database from backups: --name <new> --from <name> [--at <moment>]
                    [--from-cluster <name>] [--size <GiB>] [--instances N] --yes
  mysql-backup   Save a dump of a MySQL database now: --name <name>
  mysql-backups  List the dumps that can be loaded: [--from-cluster <name>]
  mysql-restore  Create another MySQL database from a dump: --name <new> --from <name> [--at <moment>]
                 [--from-cluster <name>] [--size <GiB>] --yes
  failover   Make the cluster that stands by (a pair or standby section) the main one, when the main
             cluster is lost or on purpose: promotes its databases, starts its apps and sends the
             visitors to it (docs/standby.md). With pair, no spec changes. --yes; there is no undo
  standby-ready  For a cold standby: the newest backup of each database of the main cluster, and how old
                 it is, read from the bucket as an activation would (only reads). --set-dns also
                 makes the witnesses answer the domains with the main cluster's address
  monitor    Watch from outside that the database replicas of this cluster stay in sync, and
             alert when they do not or when the cluster stops reporting (docs/monitor.md): --yes.
             From Cloudflare, or from a witness with monitor: { witness: <file> } in the spec.
             With --remove --yes, stop watching it
  witness    For a witness spec (docs/witness.md): a small machine on a third provider that the
             clusters report to. Without options, save a plan and print its cost; --plan-id <id>
             creates or changes it (a plan that deletes the volume of the metrics, only with
             --delete-metrics); --test sends a test alert; --remove --yes deletes it.
             With telemetry (docs/telemetry.md): --query <PromQL> reads the metrics; --logs
             <LogsQL> reads the logs (--since 24h, --limit 100); --open serves its Grafana
             on this computer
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

Team access through the gateway (docs/remote-access.md); <file> is stardust-access.yaml at the root of the
repository of the specs, committed like them:
  access     list (default) | grant --name <who> --role <cluster>=<viewer|deployer|operator> ... [--days N]
             (* for every cluster; the token is printed once, only in a terminal) | revoke --name <who>
             | second-person --cluster <name or *> [--off]: there, who applies a plan through the
             gateway must be someone else than who made it
  gateway    stardust gateway <checkout of the repository>: serve the MCP tools over HTTP to people with a
             token, only the ones their role allows. [--branch <branch to follow>] [--port 8787]
             [--host 127.0.0.1] [--access <grants file, from the root>] [--max-stale <minutes without
             reading the branch before refusing every request, 5>]. Serve it behind HTTPS
`;

type LogValues = { app?: string; lines?: string; since?: string; errors?: boolean; grep?: string; previous?: boolean; source?: string };

/** The options of logs, checked. */
function logRequest(values: LogValues): import("./logs.js").LogsRequest {
  if (!values.app) throw new SpecError("logs needs --app <name>: an app of the spec, a database, Redis or Convex of its platform, or deployer.");
  const source = values.source ?? "auto";
  if (source !== "auto" && source !== "live" && source !== "witness") throw new SpecError("--source is auto, live or witness.");
  const { app, since, grep, errors, previous } = values;
  return { app, since, grep, errors, previous, source, ...(values.lines === undefined ? {} : { lines: Number(values.lines) }) };
}

/** logs: live from the pods, or from the witness that keeps the cluster's logs, whichever has them (logs.ts). */
async function logsCommand(t: import("./inventory/targets.js").ClusterTarget, values: LogValues): Promise<string> {
  const { readLogsAnywhere } = await import("./logs.js");
  const witness = () => clusterLogsWitness(t);
  return readLogsAnywhere(t.spec, logRequest(values), { run: (args) => engine.kubectl(t.dir, args), ...(t.spec.platform?.telemetry?.logs ? { witness } : {}) });
}

/** The witness that keeps a cluster's logs, for logs. */
async function clusterLogsWitness(t: import("./inventory/targets.js").ClusterTarget) {
  const targets = await import("./inventory/targets.js");
  const { witnessEndpoint } = await import("./witness/index.js");
  const { w, dir } = await targets.witnessTarget({ specFile: await targets.telemetryWitnessFile(t) });
  return { w, find: () => witnessEndpoint(w, dir), password: backupPassword };
}

/** The commands that only read a running cluster, given by its spec file or by its name in the inventory. */
const BY_NAME = new Set(["status", "drift", "logs"]);

async function readCommand(command: string, given: string, values: LogValues): Promise<void> {
  const isFile = await import("node:fs/promises").then((fs) => fs.stat(given).then((s) => s.isFile(), () => false));
  const t = await (await import("./inventory/targets.js")).clusterTarget(isFile ? { specFile: given } : { cluster: given });
  if (command === "status") return console.log(await (await import("./status.js")).clusterStatus(t.spec, t.dir));
  if (command === "logs") return console.log(await logsCommand(t, values));
  await (await import("./credentials.js")).loadCredentials(t.spec);
  console.log(await (await import("./drift.js")).checkDrift(t.dir));
}

/** list: what this computer deployed, checked against the providers (inventory/). */
async function listCommand(folders: string[], offline: boolean): Promise<void> {
  console.log(await (await import("./inventory/index.js")).inventory({ folders, offline }));
}

function check(spec: Spec): void {
  const findings = lint(spec);
  for (const f of findings) console.error(`${f.level}: ${f.message}`);
  if (findings.some((f) => f.level === "error")) throw new SpecError("The spec has errors; fix them first.");
}

/** The witness has a spec of its own, not a cluster's (witness/). */
type WitnessValues = { "plan-id"?: string; "delete-metrics"?: boolean; remove?: boolean; yes?: boolean; test?: boolean; query?: string; logs?: string; since?: string; limit?: string; open?: boolean; fill?: string };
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

const logsWitness: WitnessAction = async (w, _file, values) => {
  const { queryLogs } = await import("./witness/logs-client.js");
  console.log(await queryLogs(w, backupPassword(), values.logs!, { since: values.since, limit: values.limit ? Number(values.limit) : undefined }));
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
  console.log(await witness.applyWitness(w, values["plan-id"] ?? "", { deleteMetrics: values["delete-metrics"], specFile: file }));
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
    [!!values.remove, removeWitness], [!!values.test, testWitness], [!!values.query, queryWitness], [!!values.logs, logsWitness],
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
  console.log(await cache.applyCache(c, values["plan-id"] ?? "", cache.cacheDir(c), file));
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
      instances: { type: "string" },
      from: { type: "string" },
      "from-cluster": { type: "string" },
      remove: { type: "boolean", default: false },
      test: { type: "boolean", default: false },
      query: { type: "string" },
      lines: { type: "string" },
      since: { type: "string" },
      errors: { type: "boolean", default: false },
      grep: { type: "string" },
      previous: { type: "boolean", default: false },
      logs: { type: "string" },
      limit: { type: "string" },
      open: { type: "boolean", default: false },
      fill: { type: "string" },
      source: { type: "string" },
      offline: { type: "boolean", default: false },
      at: { type: "string" },
      "keep-volumes": { type: "boolean" },
      "delete-volumes": { type: "boolean" },
      "skip-check": { type: "boolean", default: false },
      activate: { type: "boolean", default: false },
      "set-dns": { type: "boolean", default: false },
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
      "max-stale": { type: "string" },
      cluster: { type: "string" },
      off: { type: "boolean", default: false },
      detail: { type: "string" },
      live: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      external: { type: "string", multiple: true },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, file] = positionals;
  if (command === "list" && !values.help) return listCommand(positionals.slice(1), Boolean(values.offline));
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
  if (command === "map") return (await import("./infra-map/command.js")).mapCommand(positionals.slice(1), values);
  if (BY_NAME.has(command)) return readCommand(command, file, values);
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
    return credentialsCommand(command, w, positionals.slice(2), values["env-file"], path.dirname(path.resolve(file)));
  }
  const spec = parseSpec(text);
  // What is kept in Infisical for this cluster, in the environment its spec names: tokens, and the password of the secrets.
  await takeInfisicalCredentials(spec.credentials?.infisical);
  // Every command that reaches a provider or the cluster may need them.
  if (!READ_ONLY.has(command)) await (await import("./credentials.js")).loadCredentials(spec);
  const ci = await import("./ci-commands.js");
  if (ci.CI_COMMANDS.has(command)) return ci.runCiCommand(command, file, spec, values);
  const reviewedPlanId = await ci.beforeDeploy(command, spec, values);
  const baseDir = path.dirname(path.resolve(file));
  // The spec with its text and its folder, as the modules shared with the MCP server take it.
  const target = { spec, specText: text, baseDir };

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
      await credentialsCommand(command, spec, positionals.slice(2), values["env-file"], baseDir);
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
      // What would make apply fail (a credential, what the platform needs, a cache without its image) stops it first.
      const { summary, steps, checks } = await (await import("./plan-checks.js")).planCluster(spec, baseDir, values["skip-check"], values.activate);
      console.log(JSON.stringify(summary, null, 2));
      await ci.afterPlan(spec, values);
      for (const line of [...steps, ...checks]) console.error(line);
      if (spec.apps?.length) console.error("Run apps without --yes to see the changes in the apps.");
      break;
    }
    case "apply": {
      const planId = values["plan-id"] ?? reviewedPlanId;
      if (!planId) throw new SpecError("apply needs --plan-id <id> from a previous plan.");
      const { registryAuthFor } = await import("./apps.js");
      const { applyWithApps } = await import("./cluster-steps.js");
      const result = await applyWithApps(engine.workdir(spec), planId, {
        email: values.email, auth: registryAuthFor(spec), log: (m) => console.error(m), baseDir: path.dirname(path.resolve(file)), specFile: path.resolve(file),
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
    case "destroy":
      if (!values.yes) throw new SpecError(`destroy deletes every machine of cluster '${spec.name}' and its data. Run it again with --yes to confirm.`);
      if (values["keep-volumes"] && values["delete-volumes"]) throw new SpecError("Choose --keep-volumes or --delete-volumes, not both.");
      console.log(await engine.destroy(engine.workdir(spec), values["keep-volumes"] ? "keep" : values["delete-volumes"] ? "delete" : undefined));
      break;
    case "platform": {
      const changes = await import("./cluster-changes.js");
      if (!values.yes) {
        for (const line of await changes.describePlatformChange(target)) console.log(line);
        console.log("Run it again with --yes to do it.");
        break;
      }
      console.log(await changes.installPlatformChange(target, (m) => console.error(m), values.email));
      break;
    }
    case "standby-ready": {
      const result = await (await import("./cold.js")).readinessReport(spec, baseDir, values["set-dns"]);
      console.log(result.text);
      if (!result.ready) process.exitCode = 1;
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
    case "apps": {
      check(spec);
      const changes = await import("./cluster-changes.js");
      if (!values.yes) {
        for (const line of await changes.describeAppsChange(target)) console.log(line);
        break;
      }
      console.log(await changes.deployAppsChange(target, { email: values.email, log: (m) => console.error(m) }));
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
    case "mysql-backup":
    case "mysql-backups":
    case "mysql-restore":
    case "postgres-backup":
    case "postgres-backups":
    case "postgres-restore":
      await databaseCommand(command, spec, values);
      break;
    case "restore-state":
      console.log(await (await import("./operations.js")).runStateRestore(spec));
      break;
    case "rollout": {
      check(spec);
      const options = { surge: !values["no-surge"], allowControlPlaneOutage: values["allow-control-plane-outage"] };
      const { target: to, dir, cache, rollout } = await prepareRollout(spec, baseDir, options);
      if (cache) console.error(cache);
      if (!values.run) {
        console.log(formatRollout(rollout));
        if (rollout.blockers.length) process.exitCode = 1;
        break;
      }
      if (rollout.id !== values["rollout-id"]) throw new SpecError(`--rollout-id does not match the current rollout (${rollout.id || "blocked"}). Review it again without --run.`);
      await executeRollout(to, dir, rollout.id, (m) => console.error(m), { ...options, allowDisruption: values["allow-disruption"] });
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

type DatabaseValues = { name?: string; from?: string; "from-cluster"?: string; at?: string; size?: string; instances?: string; yes?: boolean };

/** An option a command cannot do without. */
function given(command: string, option: string, value: string | undefined, hint = ""): string {
  if (!value) throw new SpecError(`${command} needs --${option} <name>${hint}.`);
  return value;
}

/** The copies of the databases: list them, save one now, restore one into a new database. As the MCP tools do. */
async function databaseCommand(command: string, spec: Spec, values: DatabaseValues): Promise<void> {
  const tools = await import("./database-tools.js");
  const which: import("./database-tools.js").Engine = command.startsWith("mysql") ? "mysql" : "postgres";
  if (command.endsWith("-backups")) return console.log(await tools.listBackups(spec, which, values["from-cluster"]));
  const name = given(command, "name", values.name);
  if (command.endsWith("-backup")) return console.log(await tools.backupNow(spec, which, name));
  const number = (value: string | undefined) => (value === undefined ? undefined : Number(value));
  const from = given(command, "from", values.from, `; see ${which}-backups`);
  const args = { engine: which, name, from, fromCluster: values["from-cluster"], at: values.at, size: number(values.size), instances: number(values.instances) };
  if (values.yes) return console.log(await tools.restoreNow(spec, args, (m) => console.error(m)));
  for (const line of await tools.describeRestore(spec, args)) console.log(line);
  console.log("Run it again with --yes to create it.");
}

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

async function credentialsCommand(command: string, spec: Holder, pairs: string[], envFile: string | undefined, baseDir: string): Promise<void> {
  const creds = await import("./credentials.js");
  if (command === "credentials") return openCredentialsPage(spec);
  if (command === "check") return checkCommand(spec, baseDir);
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
async function checkCommand(spec: Holder, baseDir: string): Promise<void> {
  const { formatChecks } = await import("./check.js");
  const { checkEverything } = await import("./preflight.js");
  await (await import("./credentials.js")).loadCredentials(spec);
  const results = await checkEverything(spec, process.env, fetch, undefined, baseDir);
  console.log(formatChecks(results));
  if (results.some((r) => r.status === "failed" || r.status === "missing")) process.exitCode = 1;
}
