import { grantAccess, listAccess, parseRoles, revokeAccess, setSecondPerson } from "./access.js";
import { SpecError } from "./spec.js";

/** `stardust access` and `stardust gateway` (docs/remote-access.md). */

type Values = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const ACCESS_COMMANDS = new Set(["access", "gateway"]);

async function grant(file: string, values: Values): Promise<void> {
  const name = str(values.name);
  if (!name) throw new SpecError("access grant needs --name <who>.");
  // An agent running this command would put the token in its chat: from an agent, the access_grant tool shows it on a page.
  if (!process.stdout.isTTY) throw new SpecError("access grant prints the token, so it runs only in a terminal. From an agent, use the access_grant tool, which shows it on a page of this computer.");
  const days = str(values.days);
  const { token, grant: g } = await grantAccess(file, { name, roles: parseRoles((values.role as string[] | undefined) ?? []), ...(days ? { days: Number(days) } : {}) });
  console.log(`Granted in ${file} to ${g.name} until ${g.expires}. Their token, shown only now (give it to them privately):\n\n  ${token}\n\nThey add the gateway with:\n  claude mcp add --transport http stardust https://<gateway>/mcp --header "Authorization: Bearer <token>"\n\nCommit and push ${file}: the token works once the gateway reads it from its branch.`);
}

async function gateway(root: string, values: Values): Promise<void> {
  const { startGateway } = await import("./gateway.js");
  const opt = (name: string, key = name) => (str(values[name]) ? { [key]: str(values[name]) } : {});
  const port = str(values.port);
  const stale = str(values["max-stale"]);
  if (stale !== undefined && !(Number(stale) > 0)) throw new SpecError("--max-stale is a number of minutes, more than 0.");
  console.error(await startGateway({ root, ...opt("branch"), ...opt("host"), ...opt("access", "accessFile"), ...(port ? { port: Number(port) } : {}), ...(stale ? { maxStaleMinutes: Number(stale) } : {}) }));
}

async function revoke(file: string, values: Values): Promise<void> {
  const name = str(values.name);
  if (!name) throw new SpecError("access revoke needs --name <who>.");
  console.log(await revokeAccess(file, name));
}

async function secondPerson(file: string, values: Values): Promise<void> {
  const cluster = str(values.cluster);
  if (!cluster) throw new SpecError("access second-person needs --cluster <name> (or * for every cluster).");
  console.log(await setSecondPerson(file, cluster, values.off !== true));
}

const ACTIONS: Record<string, (file: string, values: Values) => Promise<void>> = {
  list: async (file) => console.log(await listAccess(file)),
  grant,
  revoke,
  "second-person": secondPerson,
};

export async function runAccessCommand(command: string, file: string, rest: string[], values: Values): Promise<void> {
  if (command === "gateway") return gateway(file, values);
  const action = ACTIONS[rest[0] ?? "list"];
  if (!action) throw new SpecError(`access ${rest[0]}: the actions are list, grant, revoke and second-person.`);
  return action(file, values);
}
