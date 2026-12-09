import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { reachApi, restoreBalancer, type Endpoint, type Outputs } from "./api-endpoint.js";
import { AUTOSCALER, autoscalerCredentials, autoscalerManifests, hasAutoscaling } from "./autoscaler.js";
import { CATALOG } from "./catalog.js";
import { compile, nodePortsPublic } from "./compile.js";
import { checkFirewalls } from "./firewalls.js";
import { expandNodes, membersFromState, parseSpec, stringifySpec, type Members, type Node, type Spec } from "./spec.js";
import * as state from "./state.js";
import { mirrorEnv } from "./cache/spec.js";
import { expiredRefusal, machinesChanged, offlineRefusal, planExpiry, type ApplyAllow } from "./apply-guards.js";
import { hintFor } from "./hints.js";
import { imageArgs, imageWarnings } from "./talos-image.js";
import { guardVolumes, type VolumeChoice } from "./storage.js";

const run = promisify(execFile);
const TOFU = process.env.STARDUST_TOFU ?? "tofu";

export class EngineError extends Error {}

/**
 * The connection to the cluster's API was not made, so the request never
 * reached it and trying again is safe. Some networks drop a share of new
 * connections; right after a machine starts, so does the API. Also when
 * `kubectl apply` could not fetch the schema it validates a manifest against:
 * that comes before anything is sent (found on DigitalOcean, a read that
 * timed out on an open connection).
 */
const UNREACHABLE = /dial tcp|connectex|Unable to connect to the server|i\/o timeout|TLS handshake timeout|connection refused|no route to host|error validating data: Get "[^"]*\/openapi\//i;
export const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000];

export async function retryUnreachable<T>(
  attempt: () => Promise<T>,
  delays: readonly number[] = RETRY_DELAYS_MS,
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (i >= delays.length || !(err instanceof EngineError) || !UNREACHABLE.test(err.message)) throw err;
      await sleep(delays[i]!);
    }
  }
}

/** Commands of OpenTofu that change no machine: they can run again. `apply` and `destroy` cannot. */
const REPEATABLE = new Set(["init", "state", "output", "plan", "show", "validate"]);

export async function tofu(dir: string, args: string[]): Promise<string> {
  const once = async () => {
    try {
      const { stdout } = await run(TOFU, args, { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
      return stdout;
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
      if (e.code === "ENOENT") throw new EngineError(`OpenTofu not found ('${TOFU}'). Install it or set STARDUST_TOFU to its path.`);
      const text = e.stderr || e.stdout || e.message;
      throw new EngineError(`tofu ${args[0]} failed:\n${text}${hintFor(text)}`);
    }
  };
  return REPEATABLE.has(args[0]!) ? retryUnreachable(once) : once();
}

/**
 * Errors of a destroy that pass by themselves: what failed is let go by the provider a little later, and a
 * destroy run again finishes. Vultr frees a reserved address only some seconds after the machine that used it
 * is deleted (seen removing a witness on 2026-12-08).
 */
const DESTROY_SETTLES = [/must be closed to detach this IP because it is being used as the main IP/i];
/** About two minutes of waiting, in steps of 15 seconds. */
const DESTROY_RETRY_MS: readonly number[] = Array.from({ length: 8 }, () => 15_000);

/**
 * `tofu destroy`, run again while it fails with an error that passes by itself (DESTROY_SETTLES); any other
 * error fails at once. The one place every destroy goes through. `run` and `sleep` are replaced in tests.
 */
export async function tofuDestroy(
  dir: string,
  run: (dir: string, args: string[]) => Promise<string> = tofu,
  delays: readonly number[] = DESTROY_RETRY_MS,
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
): Promise<string> {
  for (let i = 0; ; i++) {
    try {
      return await run(dir, ["destroy", "-auto-approve", "-input=false", "-no-color"]);
    } catch (err) {
      if (i >= delays.length || !(err instanceof EngineError) || !DESTROY_SETTLES.some((re) => re.test(err.message))) throw err;
      await sleep(delays[i]!);
    }
  }
}

const KUBECTL = process.env.STARDUST_KUBECTL ?? "kubectl";

/**
 * `kubectl apply` reads and then creates: two steps of apply that make the same object at once (the namespace of
 * the databases, seen on 2026-12-08) leave one with AlreadyExists. Applying again is safe and finds it there.
 */
const RACED = /AlreadyExists/;

export async function kubectl(dir: string, args: string[], stdin?: string): Promise<string> {
  for (let i = 0; ; i++) {
    try {
      return await kubectlOnce(dir, args, stdin);
    } catch (err) {
      if (args[0] !== "apply" || i >= 2 || !(err instanceof EngineError) || !RACED.test(err.message)) throw err;
    }
  }
}

function kubectlOnce(dir: string, args: string[], stdin?: string): Promise<string> {
  return retryUnreachable(() => kubectlExec(dir, args, stdin));
}

/** kubectl once, without trying again: for probes that have somewhere else to try. */
export function kubectlExec(dir: string, args: string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(KUBECTL, ["--kubeconfig", path.join(dir, "kubeconfig"), ...args], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return reject(new EngineError(`kubectl not found ('${KUBECTL}'). Install it or set STARDUST_KUBECTL to its path.`));
      const said = stderr || err.message;
      reject(new EngineError(`kubectl ${args[0]} failed: ${said}${hintFor(said)}`));
    });
    child.stdin?.end(stdin ?? "");
  });
}

/** State and generated configuration live in one directory per cluster. */
export function workdir(spec: Spec, base = process.cwd()): string {
  return path.join(base, ".stardust", spec.name);
}

export async function write(spec: Spec, dir: string, nodes?: Node[]): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "main.tf.json");
  const backend = state.backendBlock(spec.name, await state.backendOf(dir));
  await writeFile(file, JSON.stringify(compile(spec, nodes, backend), null, 2) + "\n");
  return file;
}

/**
 * Which nodes exist in each autoscaled pool, read from the state. Empty for a
 * cluster without autoscaled pools or one that was never deployed.
 */
export async function loadMembers(spec: Spec, dir: string): Promise<Members> {
  if (!spec.pools.some((p) => p.autoscale)) return {};
  let listing: string;
  try {
    listing = await tofu(dir, ["state", "list"]);
  } catch {
    return {}; // no state yet
  }
  const members = membersFromState(spec, listing.split("\n"));
  // A pool with no machines in the state has not been deployed yet: it starts at `count`.
  for (const [pool, indices] of Object.entries(members)) if (indices.length === 0) delete members[pool];
  return members;
}

/** Public addresses of the nodes, as the last apply left them. */
export async function nodeAddresses(dir: string): Promise<string[]> {
  const nodes = JSON.parse(await tofu(dir, ["output", "-json", "nodes"])) as Record<string, string>;
  const found = Object.values(nodes).filter((ip) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip));
  if (!found.length) throw new EngineError(`The state in ${dir} has no node addresses. Run plan and apply first.`);
  return found;
}

/** Public address of the load balancer of each pool that has one, as the last apply left them. */
export async function poolAddresses(dir: string): Promise<Record<string, string>> {
  let raw: string;
  try {
    raw = await tofu(dir, ["output", "-json", "load_balancers"]);
  } catch {
    // Applied before stardust kept them: the next plan and apply add them, changing nothing else.
    throw new EngineError(`The state in ${dir} does not list the addresses of the load balancers yet. Run plan and apply of that cluster once.`);
  }
  return JSON.parse(raw) as Record<string, string>;
}

/** The spec of the last successful apply or rollout, or undefined if the cluster was never deployed. */
export async function loadApplied(dir: string): Promise<Spec | undefined> {
  try {
    return parseSpec(await readFile(path.join(dir, "applied.yaml"), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export async function saveApplied(spec: Spec, dir: string): Promise<void> {
  await writeFile(path.join(dir, "applied.yaml"), stringifySpec(spec));
}

/**
 * After apps or platform changed the cluster on their own: the applied spec gets that section of the
 * spec, and only it. The machines are still the ones of the last apply. Without it, what compares with
 * the applied spec (a standby cluster, the next plan) would see the apps or databases from before.
 */
export async function saveAppliedSection(spec: Spec, dir: string, section: "apps" | "platform"): Promise<void> {
  const applied = await loadApplied(dir);
  if (!applied) return;
  const { [section]: _old, ...rest } = applied;
  await saveApplied({ ...rest, ...(spec[section] === undefined ? {} : { [section]: spec[section] }) } as Spec, dir);
}

/** Checks the generated configuration against the provider schemas. Needs no credentials. */
export async function validate(spec: Spec, dir: string): Promise<void> {
  await write(spec, dir);
  await tofu(dir, ["init", "-input=false", "-no-color"]);
  await tofu(dir, ["validate", "-no-color"]);
}

export interface PlanSummary {
  /** Hash of the saved plan; `apply` only accepts this exact plan. */
  planId: string;
  create: string[];
  update: string[];
  replace: string[];
  delete: string[];
  warnings: string[];
  /** After this moment apply refuses the plan: a day after it was made, or an hour when it creates Vultr's Talos image. */
  expires: string;
}

const planFile = (dir: string) => path.join(dir, "plan.bin");
const hash = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 16);

/** What a saved plan of that folder creates, updates, replaces and deletes, by address. */
export async function plannedChanges(dir: string, file: string): Promise<Pick<PlanSummary, "create" | "update" | "replace" | "delete">> {
  // SAFETY: the JSON of `tofu show` has this shape; a missing list is read as no changes.
  const shown = JSON.parse(await tofu(dir, ["show", "-json", file])) as { resource_changes?: { address: string; change: { actions: string[] } }[] };
  const changes = { create: [] as string[], update: [] as string[], replace: [] as string[], delete: [] as string[] };
  for (const rc of shown.resource_changes ?? []) {
    const a = rc.change.actions;
    if (a.includes("create") && a.includes("delete")) changes.replace.push(rc.address);
    else if (a.includes("create")) changes.create.push(rc.address);
    else if (a.includes("update")) changes.update.push(rc.address);
    else if (a.includes("delete")) changes.delete.push(rc.address);
  }
  return changes;
}

export async function plan(spec: Spec, dir: string): Promise<PlanSummary> {
  // The load balancer of the API back in the kubeconfig, if the last apply went around it and it answers now.
  await restoreApiBalancer(dir, 0).catch(() => "");
  await write(spec, dir);
  await state.init(dir, tofu);
  // Autoscaled pools keep the nodes the autoscaler gave them, not the initial count.
  const members = await loadMembers(spec, dir);
  if (Object.keys(members).length) await write(spec, dir, expandNodes(spec, members));
  // Vultr downloads the Talos image from an address resolved now (talos-image.ts).
  const resolved = Date.now();
  const image = await imageArgs(spec.provider, spec.talosVersion ?? CATALOG.talosVersion);
  await tofu(dir, ["plan", "-input=false", "-no-color", "-lock-timeout=10m", "-out=plan.bin", ...image]);
  const changes = await plannedChanges(dir, "plan.bin");
  await writeFile(path.join(dir, "planned.yaml"), stringifySpec(spec));
  const expiring = imageWarnings(changes.create, image);
  const summary: PlanSummary = { planId: await hash(planFile(dir)), ...changes, warnings: [...expiring], expires: planExpiry(resolved, expiring.length > 0) };
  if (machinesChanged(summary).length) {
    summary.warnings.push("This plan resizes, replaces or deletes running machines all at once, which takes workloads offline. Use rollout to make the same change one node at a time. apply refuses this plan unless it is given --allow-offline (allowOffline: true in the MCP tool).");
  }
  await writeFile(summaryFile(dir), JSON.stringify(summary));
  return summary;
}

const summaryFile = (dir: string) => path.join(dir, "plan-summary.json");

/** Whether two plans make the same changes to the same resources. */
function sameChanges(a: PlanSummary, b: PlanSummary): boolean {
  const key = (s: PlanSummary) => JSON.stringify([s.create, s.update, s.replace, s.delete].map((l) => [...l].sort()));
  return key(a) === key(b);
}

const applyArgs = ["apply", "-input=false", "-no-color", "-lock-timeout=10m", "plan.bin"];

/**
 * The saved plan, applied. The autoscaler in the cluster writes the state each
 * time it adds or removes a node, and OpenTofu then refuses a plan made
 * before: "Saved plan is stale". Then, with the autoscaler paused, it plans
 * again; if that makes the same changes as the plan that was reviewed, it
 * applies it, and otherwise asks for a new plan. apply puts the autoscaler
 * back afterwards (settle).
 */
async function applySaved(spec: Spec, dir: string): Promise<string> {
  return applyReviewed({
    apply: () => tofu(dir, applyArgs),
    reviewed: async () => JSON.parse(await readFile(summaryFile(dir), "utf8").catch(() => "null")) as PlanSummary | null,
    pause: async () => hasAutoscaling(spec) && (await stopAutoscaler(false, (args) => kubectl(dir, args)).catch(() => false)),
    replan: () => plan(spec, dir),
    resume: () => resumeAutoscaler(dir),
  });
}

/** What applySaved does, apart from OpenTofu and the cluster. */
export async function applyReviewed(d: {
  apply: () => Promise<string>;
  reviewed: () => Promise<PlanSummary | null>;
  pause: () => Promise<boolean>;
  replan: () => Promise<PlanSummary>;
  resume: () => Promise<void>;
}): Promise<string> {
  try {
    return await d.apply();
  } catch (err) {
    if (!/Saved plan is stale/.test((err as Error).message)) throw err;
  }
  const reviewed = await d.reviewed();
  const paused = await d.pause();
  try {
    const again = await d.replan();
    if (!reviewed || !sameChanges(reviewed, again)) {
      throw new EngineError("The cluster changed after the plan (node autoscaling added or removed a machine), and planning again gives other changes. Run plan again and review it.");
    }
    return `The cluster changed after the plan (node autoscaling); planned again with the same changes.\n${await d.apply()}`;
  } catch (err) {
    if (paused) await d.resume().catch(() => undefined);
    throw err;
  }
}

/** Deletes every machine, load balancer and firewall of the cluster. Disks of applications only when asked. */
export async function destroy(dir: string, volumes?: VolumeChoice): Promise<string> {
  const spec = await loadApplied(dir);
  const finishVolumes = await guardVolumes(dir, spec, volumes, (args) => kubectl(dir, args));
  // Before the machines go: the domains must not be sent to them any more.
  const released = spec ? await releaseTrafficOf(spec, dir, true) : [];
  const inCluster = (await state.backendOf(dir)) === "kubernetes";
  let paused = false;
  if (spec && hasAutoscaling(spec)) paused = await stopAutoscaler(inCluster, (args) => kubectl(dir, args));
  if (spec && inCluster) {
    // The state lives in the cluster being destroyed: bring it to disk first.
    try {
      await state.moveToDisk(dir, tofu, () => write(spec, dir));
    } catch (err) {
      if (paused) await resumeAutoscaler(dir).catch(() => undefined);
      throw new EngineError(`Could not read the state from the cluster (${(err as Error).message.split("\n")[0]}). If the cluster is gone, run restore-state and then destroy again.`);
    }
  }
  const out = await tofuDestroy(dir);
  for (const f of ["applied.yaml", "kubeconfig", "state-backup.json"]) await rm(path.join(dir, f), { force: true });
  await (await import("./inventory/registry.js")).forgetQuietly("cluster", dir);
  return [...released, out, await finishVolumes()].filter(Boolean).join("\n");
}

/** destroy: the cluster out of Cloudflare's load balancers, when it has them in front; with apply false, what that would do. */
export async function releaseTrafficOf(spec: Spec, dir: string, apply: boolean): Promise<string[]> {
  const { releaseCloudflare } = await import("./traffic/release.js");
  // The other cluster of the pair is deployed from the same folder, next to this one.
  const deployed = async (name: string) => !!(await loadApplied(path.join(path.dirname(dir), name)));
  return releaseCloudflare(spec, { apply, addresses: () => poolAddresses(dir), deployed });
}

/** Writes the kubeconfig of the cluster next to its state. */
export async function writeKubeconfig(dir: string): Promise<string> {
  const file = path.join(dir, "kubeconfig");
  await writeFile(file, await tofu(dir, ["output", "-raw", "kubeconfig"]), { mode: 0o600 });
  return file;
}

/** Installs, updates or removes node autoscaling in the cluster to match the spec. */
export async function deployAutoscaler(spec: Spec, dir: string): Promise<string> {
  const { namespace, name } = AUTOSCALER;
  if (!hasAutoscaling(spec)) {
    await kubectl(dir, ["delete", "deployment", name, "-n", namespace, "--ignore-not-found"]);
    return "";
  }
  // With its token, the mirrors of the cache's registry: the agent plans the same configuration, and would take them off the nodes without.
  const credentials = { ...autoscalerCredentials(spec, CATALOG.providers[spec.provider].credentialEnv), ...(await mirrorEnv(dir)) };
  await kubectl(dir, ["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: autoscalerManifests(spec, credentials) }));
  const pools = spec.pools.filter((p) => p.autoscale).map((p) => `${p.name} (${p.autoscale!.min}–${p.autoscale!.max})`).join(", ");
  return autoscalerStatus(pools, (args) => kubectl(dir, args));
}

/** Waits for the autoscaler to start: installed is not the same as working. */
export async function autoscalerStatus(pools: string, run: (args: string[]) => Promise<unknown>): Promise<string> {
  const { namespace, name } = AUTOSCALER;
  try {
    // Longer than the agent's startup probe allows it, plus pulling the images.
    await run(["rollout", "status", `deployment/${name}`, "-n", namespace, "--timeout=7m"]);
    return `Node autoscaling is running in the cluster for: ${pools}.`;
  } catch (err) {
    const reason = (err as Error).message.trim().split("\n").at(-1);
    return `Warning: node autoscaling is installed for ${pools} but did not start (${reason}). Look at it with: kubectl -n ${namespace} describe pod -l app.kubernetes.io/name=${name}`;
  }
}

const pauseArgs = ["scale", "deployment", AUTOSCALER.name, "-n", AUTOSCALER.namespace, "--replicas=0", "--request-timeout=20s"];
const pausedArgs = ["wait", "--for=delete", "pod", "-l", `app.kubernetes.io/name=${AUTOSCALER.name}`, "-n", AUTOSCALER.namespace, "--timeout=16m"];

/** Stops the autoscaler and waits until any change it was making has finished. */
export async function pauseAutoscaler(dir: string): Promise<void> {
  await kubectl(dir, pauseArgs);
  await kubectl(dir, pausedArgs);
}

/**
 * Stops the autoscaler before the cluster is destroyed, so it does not create
 * machines meanwhile. Returns whether there was one to stop. With the state on
 * disk the cluster may already be gone, and that must not block the deletion.
 */
export async function stopAutoscaler(stateInCluster: boolean, run: (args: string[]) => Promise<unknown>): Promise<boolean> {
  try {
    await run(pauseArgs);
  } catch (err) {
    const message = (err as Error).message;
    if (!stateInCluster || /\(NotFound\)/.test(message)) return false;
    throw new EngineError(`Could not stop node autoscaling, so nothing was deleted (${message.split("\n")[0]}). If the cluster is gone, run restore-state and then destroy again.`);
  }
  try {
    await run(pausedArgs);
  } catch (err) {
    throw new EngineError(`Node autoscaling is still finishing a change, so nothing was deleted (${(err as Error).message.split("\n")[0]}). Run destroy again.`);
  }
  return true;
}

export async function resumeAutoscaler(dir: string): Promise<void> {
  await kubectl(dir, ["scale", "deployment", AUTOSCALER.name, "-n", AUTOSCALER.namespace, "--replicas=1"]);
}

/** After a change: settle where the state lives and bring node autoscaling in line with the spec. */
export const NODEPORT_ADDRESSES = "--nodeport-addresses=0.0.0.0/0";

/**
 * The JSON patch that makes kube-proxy serve node ports on every address, or
 * undefined if it already does. Talos sets it in a new cluster from its
 * configuration (compile.ts), but writes kube-proxy only at bootstrap: in a
 * cluster that already exists, the change has to be made here.
 */
export function kubeProxyPatch(command: string[]): object[] | undefined {
  if (command.includes(NODEPORT_ADDRESSES)) return undefined;
  const at = command.findIndex((arg) => arg.startsWith("--nodeport-addresses="));
  return at >= 0
    ? [{ op: "replace", path: `/spec/template/spec/containers/0/command/${at}`, value: NODEPORT_ADDRESSES }]
    : [{ op: "add", path: "/spec/template/spec/containers/0/command/-", value: NODEPORT_ADDRESSES }];
}

async function openNodePorts(dir: string): Promise<string> {
  const found = await kubectl(dir, ["get", "daemonset", "kube-proxy", "-n", "kube-system", "--ignore-not-found", "-o", "jsonpath={.spec.template.spec.containers[0].command}"]);
  // A cluster just created has no kube-proxy yet: it starts with the option, from the machine configuration.
  // Seen on 2026-12-08 with the first apply of a pair, which warned for nothing.
  if (!found.trim()) return "";
  const patch = kubeProxyPatch(JSON.parse(found) as string[]);
  if (!patch) return "";
  await kubectl(dir, ["patch", "daemonset", "kube-proxy", "-n", "kube-system", "--type=json", "-p", JSON.stringify(patch)]);
  await kubectl(dir, ["rollout", "status", "daemonset/kube-proxy", "-n", "kube-system", "--timeout=5m"]);
  return "kube-proxy now serves the inbound ports on the public addresses too.";
}

export async function settle(spec: Spec, dir: string, previous?: Spec): Promise<string> {
  const messages = [await settleState(spec, dir)];
  if (nodePortsPublic(spec)) {
    try {
      messages.push(await openNodePorts(dir));
    } catch (err) {
      messages.push(`Warning: the inbound ports may answer only on the private addresses (${(err as Error).message.split("\n")[0]}). Run apply again.`);
    }
  }
  if (hasAutoscaling(spec) || (previous && hasAutoscaling(previous))) {
    try {
      messages.push(await deployAutoscaler(spec, dir));
    } catch (err) {
      messages.push(`Warning: node autoscaling was not set up (${(err as Error).message.split("\n")[0]}).`);
    }
  }
  return messages.filter(Boolean).join("\n");
}

/**
 * Waits until a probe of the Kubernetes API succeeds. Right after the bootstrap
 * the API takes a minute or two to answer. Gives up at once if kubectl is
 * missing, and after the timeout otherwise: the caller then finds out itself.
 */
export async function waitForApi(
  probe: () => Promise<unknown>,
  { timeoutMs = 5 * 60_000, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), now = Date.now } = {},
): Promise<boolean> {
  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      await probe();
      return true;
    } catch (err) {
      if (err instanceof EngineError && err.message.startsWith("kubectl not found")) return false;
      if (now() >= deadline) return false;
    }
    await sleep(5_000);
  }
}

/** After a change: keep the state in the cluster, and a current copy on disk. */
export async function settleState(spec: Spec, dir: string): Promise<string> {
  if ((await state.backendOf(dir)) !== "local") {
    await state.backup(dir, tofu);
    const balancer = await restoreApiBalancer(dir, 0);
    return ["State saved in the cluster; copy on disk updated.", ...(balancer ? [balancer] : [])].join("\n");
  }
  let reason = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await writeKubeconfig(dir);
      // SAFETY: `tofu output -json` of the configuration stardust writes.
      await reachApi(apiEndpoint(dir), JSON.parse(await tofu(dir, ["output", "-json"])) as Outputs);
      await state.moveToCluster(dir, tofu, () => write(spec, dir));
      return "State moved into the cluster (secret tfstate-default-" + spec.name + " in kube-system); a copy stays on disk.";
    } catch (err) {
      // Seen once right after a cluster was created, and gone a few minutes later.
      reason = errorReason(err as Error);
      if (attempt === 1) await new Promise((r) => setTimeout(r, 15_000));
    }
  }
  return `Warning: the state could not be moved into the cluster and stays on disk (${reason}). The next apply tries again; until then this folder holds the only copy of the state.`;
}

/**
 * The line of an error that says what went wrong: tofu's start with a header such as
 * "tofu init failed:" and give the reason in an "Error:" line below it.
 */
export function errorReason(err: Error): string {
  const lines = err.message.split("\n").map((l) => l.trim()).filter(Boolean);
  const detail = lines.find((l) => l.startsWith("Error:")) ?? lines[1];
  return lines[0]?.endsWith(":") && detail ? `${lines[0]} ${detail}` : (lines[0] ?? err.message);
}

const apiEndpoint = (dir: string): Endpoint => ({
  file: path.join(dir, "kubeconfig"),
  // Once each: a balancer that does not answer yet must not cost the retries of kubectl (80 s, seen on 2026-12-08).
  answers: () => kubectlExec(dir, ["get", "--raw=/readyz", "--request-timeout=5s"]).then(() => true, () => false),
});

/** After apply: the load balancer of the API back in the kubeconfig, if apply had to go around it (api-endpoint.ts). */
export const restoreApiBalancer = (dir: string, timeoutMs?: number): Promise<string> => restoreBalancer(apiEndpoint(dir), timeoutMs);

/** Recovers the state from the copy on disk when the cluster cannot be reached. */
export async function restoreState(spec: Spec, dir: string): Promise<void> {
  await state.restoreFromBackup(dir, tofu, () => write(spec, dir));
}

export { state };

/**
 * What the saved plan changes and when it expires: what plan wrote of it, or,
 * when that is of another plan (or from before it was written), read again.
 */
async function savedSummary(dir: string, planId: string): Promise<Pick<PlanSummary, "update" | "replace" | "delete" | "expires">> {
  // SAFETY: written by plan; one written before plans expired has no `expires`.
  const saved = JSON.parse(await readFile(summaryFile(dir), "utf8").catch(() => "null")) as (Omit<PlanSummary, "expires"> & { expires?: string }) | null;
  const changes = saved?.planId === planId ? saved : await plannedChanges(dir, "plan.bin");
  // Without the moment plan wrote: the one the plan file was saved at.
  const expires = (saved?.planId === planId && saved.expires) || planExpiry((await stat(planFile(dir))).mtimeMs, false);
  return { update: changes.update, replace: changes.replace, delete: changes.delete, expires };
}

/** Applies a previously reviewed plan and nothing else. Refuses what `allow` does not accept (apply-guards.ts). */
export async function apply(dir: string, planId: string, allow: ApplyAllow = {}): Promise<string> {
  let actual: string;
  try {
    actual = await hash(planFile(dir));
  } catch {
    throw new EngineError("No saved plan found. Run plan first.");
  }
  if (actual !== planId) {
    throw new EngineError(`Plan id mismatch: the saved plan is ${actual}, not ${planId}. Run plan again and review it.`);
  }
  const saved = await savedSummary(dir, planId);
  const refusal = expiredRefusal(saved.expires, Date.now()) ?? offlineRefusal(saved, allow);
  if (refusal) throw new EngineError(refusal);
  const spec = parseSpec(await readFile(path.join(dir, "planned.yaml"), "utf8"));
  const out = await applySaved(spec, dir);
  const iso = await detachVultrIsos(spec, dir);
  const previous = await loadApplied(dir);
  // Before anything else: without the firewall, the API may not answer. On failure the cluster still exists.
  await copyFile(path.join(dir, "planned.yaml"), path.join(dir, "applied.yaml"));
  const before = await checkFirewalls(spec);
  const settled = await settle(spec, dir, previous);
  const after = await checkFirewalls(spec);
  return [out, iso, before, settled, after === before ? "" : after].filter(Boolean).join("\n");
}

/** On Vultr, the Talos ISO off the servers that have it; they reboot, so it waits for the API again. */
async function detachVultrIsos(spec: Spec, dir: string): Promise<string> {
  if (spec.provider !== "vultr") return "";
  const { detachIsosNote, nodeState } = await import("./vultr-iso.js");
  // On a first apply the kubeconfig is not on the disk yet (settle writes it later): without it no node
  // could be read, none counted as joined, and every ISO stayed after a 5 minute wait (seen 2026-12-08).
  const there = await readFile(path.join(dir, "kubeconfig"), "utf8").then((t) => t.trim() !== "", () => false);
  if (!there) await writeKubeconfig(dir).catch(() => undefined);
  // Only nodes that joined: one still installing Talos would be left with an empty disk.
  const nodes = async () => nodeState(await kubectl(dir, ["get", "nodes", "-o", "json", "--request-timeout=15s"]));
  const note = await detachIsosNote(spec.name, process.env.VULTR_API_KEY, nodes);
  if (note.startsWith("Vultr: detached")) await waitForApi(() => kubectl(dir, ["get", "--raw=/readyz", "--request-timeout=10s"]));
  return note;
}
