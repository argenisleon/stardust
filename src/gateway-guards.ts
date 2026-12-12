import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * What the gateway (gateway.ts) keeps between requests: the plans made through it, on disk so an apply
 * still finds its plan after a restart, and the requests with a wrong token, to stop guessing.
 */

/** A plan id lives as long as the preview it came from (reviewed.ts): 15 minutes. */
const PLAN_MS = 15 * 60_000;

export interface Planned {
  /** Who made the plan. */
  by: string;
  /** The tool that takes its id. */
  tool: string;
  at: number;
}

/** The plans made through the gateway, in a file of the checkout's .stardust (never committed). */
export class PlanStore {
  private plans?: Map<string, Planned>;

  constructor(
    private readonly file: string,
    private readonly now: () => number,
  ) {}

  private async load(): Promise<Map<string, Planned>> {
    if (!this.plans) {
      const raw = await readFile(this.file, "utf8").catch(() => "{}");
      let saved: Record<string, Planned> = {};
      try {
        saved = JSON.parse(raw) as Record<string, Planned>;
      } catch {
        // A file cut short loses its plans: they are made again.
      }
      this.plans = new Map(Object.entries(saved));
    }
    for (const [id, p] of this.plans) if (this.now() - p.at > PLAN_MS) this.plans.delete(id);
    return this.plans;
  }

  private async save(plans: Map<string, Planned>): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    // Through another file, so a restart in the middle never leaves half of it.
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(plans)), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  async get(id: string): Promise<Planned | undefined> {
    return (await this.load()).get(id);
  }

  /** Adds the plans a call gave and takes away the one it used. */
  async update(made: { id: string; by: string; tool: string }[], used?: string): Promise<void> {
    if (!made.length && !used) return;
    const plans = await this.load();
    for (const p of made) plans.set(p.id, { by: p.by, tool: p.tool, at: this.now() });
    if (used) plans.delete(used);
    await this.save(plans);
  }
}

const FAIL_WINDOW_MS = 15 * 60_000;
export const MAX_FAILURES = 10;

/** Requests with a token that is not valid, by address: after MAX_FAILURES in 15 minutes, that address waits. */
export class FailureLimit {
  private readonly failures = new Map<string, number[]>();

  constructor(private readonly now: () => number) {}

  private recent(address: string): number[] {
    const kept = (this.failures.get(address) ?? []).filter((t) => this.now() - t < FAIL_WINDOW_MS);
    if (kept.length) this.failures.set(address, kept);
    else this.failures.delete(address);
    return kept;
  }

  /** Seconds the address must wait, or 0 when it may try. */
  waitFor(address: string): number {
    const kept = this.recent(address);
    if (kept.length < MAX_FAILURES) return 0;
    return Math.max(1, Math.ceil((kept[0]! + FAIL_WINDOW_MS - this.now()) / 1000));
  }

  fail(address: string): void {
    this.failures.set(address, [...this.recent(address), this.now()]);
  }
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Who a request comes from. Behind a proxy on the same machine (Caddy), every request comes from
 * loopback, so the address is the one the proxy adds last to X-Forwarded-For; from anywhere else that
 * header is not trusted, since the caller writes it.
 */
export function clientAddress(req: Request, peer: string | undefined): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (peer && LOOPBACK.has(peer) && forwarded) return forwarded.split(",").at(-1)!.trim() || peer;
  return peer ?? "unknown";
}

/**
 * Credentials that create or delete machines, or make other tokens. No tool the gateway offers needs
 * them (they only plan and apply what runs inside clusters that exist), so the gateway never holds
 * them, even when its environment or the Infisical environment it reads has them.
 */
const MACHINE_CREDENTIALS = ["DIGITALOCEAN_TOKEN", "HCLOUD_TOKEN", "VULTR_API_KEY", "GOOGLE_CREDENTIALS", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "STARDUST_VULTR_SETUP_KEY", "STARDUST_DO_SPACES_SETUP_TOKEN", "STARDUST_CLOUDFLARE_SETUP_TOKEN"];

/** Takes the machine credentials out of the environment, and says which it found so the owner removes them where they came from. */
export function dropMachineCredentials(env: Record<string, string | undefined>): string | undefined {
  const found = MACHINE_CREDENTIALS.filter((n) => env[n]);
  for (const n of found) delete env[n];
  if (!found.length) return undefined;
  return `The gateway dropped ${found.join(", ")} from its environment: they create or delete machines, and no tool it offers needs them. Take them out of the gateway's environment file and of the Infisical environment it reads (docs/remote-access.md).`;
}
