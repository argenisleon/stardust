import { execFile } from "node:child_process";
import { registryAuthFor } from "./apps.js";
import { CATALOG } from "./catalog.js";
import type { Cache } from "./cache/spec.js";
import { checkInfisicalSources, checkSecretsFiles } from "./app-vars-check.js";
import { checkHolder, type CheckResult, type Fetch } from "./check.js";
import { digitalOcean } from "./digitalocean-api.js";
import { googleToken, parseServiceAccount } from "./google.js";
import { parseImage, resolveDigest } from "./registry.js";
import { checkMachineSizes } from "./size-check.js";
import type { Spec } from "./spec.js";
import type { Witness } from "./witness/spec.js";

/**
 * What a deployment needs besides valid credentials, and that would otherwise
 * be found missing by `apply`, some of it with the machines already created:
 * the programs stardust runs, the images of the apps and their secret
 * variables, and what each provider wants prepared once (an SSH key, the
 * Talos image). Only reads.
 */

type Env = Record<string, string | undefined>;
/** Runs a program; rejects with code ENOENT when it is not installed. Replaced by a fake in tests. */
export type Probe = (command: string, args: string[]) => Promise<void>;

const timeout = () => AbortSignal.timeout(20_000);
const result = (name: string, status: CheckResult["status"], detail: string): CheckResult => ({ name, status, detail });
const firstLine = (err: unknown) => (err as Error).message.split("\n")[0]!;

const runTool: Probe = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 20_000, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });

interface Tool {
  name: string;
  command: (env: Env) => string;
  args: string[];
  variable: string;
  usedFor: string;
}

const TOOLS: Record<"tofu" | "kubectl", Tool> = {
  tofu: { name: "OpenTofu", command: (env) => env.STARDUST_TOFU ?? "tofu", args: ["version"], variable: "STARDUST_TOFU", usedFor: "plan and apply create the machines with it" },
  kubectl: { name: "kubectl", command: (env) => env.STARDUST_KUBECTL ?? "kubectl", args: ["version", "--client"], variable: "STARDUST_KUBECTL", usedFor: "apply installs the platform and the apps with it, after the machines are created" },
};

async function checkTool(tool: Tool, env: Env, probe: Probe): Promise<CheckResult> {
  const command = tool.command(env);
  try {
    await probe(command, tool.args);
  } catch (err) {
    // Any other failure still means the program is there.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return result(tool.name, "failed", `Not found ('${command}') where stardust runs: ${tool.usedFor}. Install it or set ${tool.variable} to its path.`);
    }
  }
  return result(tool.name, "ok", "Installed.");
}

const checkTools = (names: Array<keyof typeof TOOLS>, env: Env, probe: Probe) => Promise.all(names.map((n) => checkTool(TOOLS[n], env, probe)));

/** Every image the apps name exists and can be pulled with the credentials the cluster will have. */
async function checkImages(spec: Spec, env: Env, request: Fetch): Promise<CheckResult[]> {
  const images = [...new Set((spec.apps ?? []).map((a) => a.image))];
  const auth = registryAuthFor(spec, env);
  return Promise.all(images.map(async (image) => {
    const name = `image ${image}`;
    if (parseImage(image).digest) return result(name, "ok", "Pinned to a digest; not looked up.");
    // A registry that does not answer says nothing of the image; one that answers "not there" does.
    let reached = true;
    const asking: Fetch = (url, init) => request(url, init).catch((err: unknown) => {
      reached = false;
      throw err;
    });
    try {
      await resolveDigest(image, auth, asking);
      return result(name, "ok", "It exists and can be pulled.");
    } catch (err) {
      if (!reached) return result(name, "failed", `Could not check it: ${firstLine(err)}`);
      return result(name, "failed", `${firstLine(err)} The app cannot start without it; apply would fail after creating the machines.`);
    }
  }));
}

/** DigitalOcean refuses to create a machine that names an SSH key the account does not have. */
async function checkSshKeys(spec: Spec, env: Env, request: Fetch): Promise<CheckResult[]> {
  const keys = spec.providers.digitalocean?.sshKeys ?? [];
  const token = env.DIGITALOCEAN_TOKEN?.trim();
  if (spec.provider !== "digitalocean" || !keys.length || !token) return [];
  const name = "providers.digitalocean.sshKeys";
  const unknown: string[] = [];
  for (const key of keys) {
    const res = await digitalOcean(token, request, 20_000)("GET", `/account/keys/${encodeURIComponent(key)}`);
    if (res.status === 404) unknown.push(key);
    // Without ssh_key: read, or with a token that is not valid, the token's own line says so.
    else if (!res.ok) return [];
  }
  if (unknown.length) return [result(name, "failed", `The DigitalOcean account has no SSH key ${unknown.join(", ")}. Add one (Settings, Security, SSH Keys) and put its id or fingerprint in the spec; machines cannot be created without it.`)];
  return [result(name, "ok", "The account has them.")];
}

/** Hetzner cannot import an image from a URL: the Talos snapshot is uploaded once, by hand. */
async function checkHetznerImage(spec: Spec, env: Env, request: Fetch): Promise<CheckResult[]> {
  const token = env.HCLOUD_TOKEN?.trim();
  if (spec.provider !== "hetzner" || !token) return [];
  const selector = spec.providers.hetzner?.imageSelector ?? "os=talos";
  const res = await request(`https://api.hetzner.cloud/v1/images?label_selector=${encodeURIComponent(selector)}&architecture=x86&status=available&per_page=1`, { headers: { authorization: `Bearer ${token}` }, signal: timeout() });
  if (!res.ok) return [];
  const found = ((await res.json()) as { images?: unknown[] }).images?.length ?? 0;
  const name = "Talos image in Hetzner";
  if (!found) return [result(name, "failed", `The project has no x86 image labelled '${selector}'. Upload the Talos snapshot once and give it that label; plan fails without it.`)];
  return [result(name, "ok", `The project has an image labelled '${selector}'.`)];
}

/** Google only imports images from its own storage: the Talos image is uploaded once to the project. */
async function checkGoogleImage(spec: Spec, env: Env, request: Fetch): Promise<CheckResult[]> {
  const key = parseServiceAccount(env.GOOGLE_CREDENTIALS ?? "");
  if (spec.provider !== "gcp" || typeof key === "string") return [];
  const project = env.GOOGLE_PROJECT?.trim() || key.project_id;
  const image = spec.providers.gcp?.image ?? `talos-${(spec.talosVersion ?? CATALOG.talosVersion).replace(/\./g, "-")}`;
  // A full path or a family of another project is left to apply.
  if (!project || image.includes("/")) return [];
  const token = await googleToken(key, request);
  const res = await request(`https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(project)}/global/images/${encodeURIComponent(image)}`, { headers: { authorization: `Bearer ${token}` }, signal: timeout() });
  const name = "Talos image in Google Cloud";
  if (res.status === 404) return [result(name, "failed", `Project '${project}' has no image '${image}'. Upload the Talos image once with that name, or set providers.gcp.image; machines cannot be created without it.`)];
  return res.ok ? [result(name, "ok", `Project '${project}' has image '${image}'.`)] : [];
}

/** A check that cannot be made says so, as those of the credentials do (plan does not stop for it), and lets the others run. */
async function attempt(name: string, run: () => Promise<CheckResult[]>): Promise<CheckResult[]> {
  try {
    return await run();
  } catch (err) {
    return [result(name, "failed", `Could not check it: ${firstLine(err)}`)];
  }
}

/** `baseDir`: the folder of the spec, where the secrets files of the apps are. */
export async function checkPrerequisites(spec: Spec, env: Env = process.env, request: Fetch = fetch, probe: Probe = runTool, baseDir = process.cwd()): Promise<CheckResult[]> {
  const groups = await Promise.all([
    checkTools(["tofu", "kubectl"], env, probe),
    attempt("images of the apps", () => checkImages(spec, env, request)),
    attempt("providers.digitalocean.sshKeys", () => checkSshKeys(spec, env, request)),
    attempt("Talos image in Hetzner", () => checkHetznerImage(spec, env, request)),
    attempt("Talos image in Google Cloud", () => checkGoogleImage(spec, env, request)),
    checkMachineSizes(spec, env, request),
    attempt("secrets files", () => checkSecretsFiles(spec, baseDir, env)),
    attempt("infisical", () => checkInfisicalSources(spec)),
  ]);
  return groups.flat();
}

/** Everything `check` tries for a cluster, a witness or a cache: its credentials, then what else the deployment needs. */
export async function checkEverything(holder: Spec | Witness | Cache, env: Env = process.env, request: Fetch = fetch, probe: Probe = runTool, baseDir = process.cwd()): Promise<CheckResult[]> {
  const credentials = await checkHolder(holder, env, request);
  // A witness and a cache are only machines: OpenTofu creates them and nothing is installed with kubectl.
  if ("pools" in holder) return [...credentials, ...(await checkPrerequisites(holder, env, request, probe, baseDir))];
  // A witness's machine is offered in its region; a cache's registry machine is left to apply.
  const sizes = "kind" in holder ? [] : await checkMachineSizes(holder, env, request);
  return [...credentials, ...(await checkTools(["tofu"], env, probe)), ...sizes];
}
