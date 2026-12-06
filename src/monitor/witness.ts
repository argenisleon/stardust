import { SpecError } from "../spec.js";
import { witnessDir, witnessEndpoint } from "../witness/index.js";
import type { Witness } from "../witness/spec.js";
import { pingKey, type Endpoint } from "./check.js";
import type { Monitor } from "./index.js";

/**
 * The monitor on the witness (witness/): created by `stardust witness`, not
 * here, because several clusters share it. Here it is only found and checked.
 */
export function witnessMonitor(w: Witness, file: string, request: typeof fetch = fetch, endpoint: () => Promise<Endpoint> = () => witnessEndpoint(w, witnessDir(w))): Monitor {
  return {
    plan: () => [`The clusters report to witness '${w.name}' (${w.provider} ${w.region}), created with stardust witness ${file}.`],
    endpoint,
    deploy: async (password) => {
      const found = await endpoint();
      let res: Response;
      try {
        res = await request(`${found.url}/status`, { headers: { authorization: `Bearer ${pingKey(password)}` }, tls: { ca: found.ca }, signal: AbortSignal.timeout(20_000) });
      } catch (err) {
        throw new SpecError(`Witness '${w.name}' does not answer at ${found.url} (${(err as Error).message}). Is its machine on?`);
      }
      if (res.status === 403) throw new SpecError(`Witness '${w.name}' has a key made from another STARDUST_BACKUP_PASSWORD. Run stardust witness ${file} with this one, and apply it.`);
      if (!res.ok) throw new SpecError(`Witness '${w.name}' answered HTTP ${res.status}.`);
      return found;
    },
  };
}
