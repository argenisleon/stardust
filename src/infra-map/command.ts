import { SpecError } from "../spec.js";
import type { External } from "./context.js";
import { formatMap, infraMap } from "./index.js";

/** `--external "AWS RDS=web,worker"`: a name, and the apps that use it (every cluster when none). */
export function parseExternal(given: string): External {
  const at = given.indexOf("=");
  const name = (at < 0 ? given : given.slice(0, at)).trim();
  if (!name) throw new SpecError(`--external needs a name, such as --external "AWS RDS=web,worker": '${given}'`);
  const apps = at < 0 ? [] : given.slice(at + 1).split(",").map((a) => a.trim()).filter(Boolean);
  return { name, ...(apps.length ? { apps } : {}) };
}

/** `stardust map <spec>...`: the map of the deployment, as Mermaid or (--json) as its graph. */
export async function mapCommand(files: string[], values: { detail?: string; live?: boolean; json?: boolean; external?: string[] }): Promise<void> {
  const detail = values.detail ?? "full";
  if (detail !== "overview" && detail !== "full") throw new SpecError(`--detail is overview or full, not '${detail}'.`);
  const map = await infraMap(files, { detail, live: values.live, external: (values.external ?? []).map(parseExternal) });
  if (values.json) return console.log(JSON.stringify(map, null, 2));
  console.log(formatMap(map));
}
