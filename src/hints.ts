/**
 * What to do about an error of a provider or of the cluster that says too
 * little by itself. The error is where the remedy belongs: whoever reads it
 * gets it, from the command line or through an agent, at the moment it
 * applies, instead of a skill having to remember every case. Each one here was
 * seen in a real test; add the next ones the same way.
 */

interface Hint {
  when: RegExp;
  /** What to do, given what the pattern matched. */
  say: (found: RegExpExecArray) => string;
}

const AGAIN = "Then plan and apply again: what was already created stays, keeps costing meanwhile, and is reused.";

const HINTS: Hint[] = [
  {
    // A DigitalOcean token made before 2026-12-08 cannot create the cluster's own SSH key, and DigitalOcean only answers 403.
    when: /Error creating SSH Key[\s\S]*\b403\b/,
    say: () => `The DigitalOcean token cannot create SSH keys. Add the scope ssh_key: create, read, delete to it (Custom Scopes; tokens made before 2026-12-08 lack it) and enter it again with credentials, or name an SSH key of the account in providers.digitalocean.sshKeys. ${AGAIN}`,
  },
  {
    // DigitalOcean names the scope; Google Cloud names the permission.
    when: /You are missing the required permission ([\w:.-]+)|Error 403: Required '([\w.]+)' permission/,
    say: (m) => `The token lacks the permission ${m[1] ?? m[2]}: check could not tell, since create and delete permissions are only found by creating. requirements lists every permission each token needs; a DigitalOcean token cannot be edited, so make a new one with all of them, enter it with credentials and run check. ${AGAIN}`,
  },
  {
    // Vultr refuses a key from an address that is not in its user's Access Control; some networks go out through several.
    when: /Unauthorized IP address:? ?([0-9a-f.:]+)?/i,
    say: (m) => `Vultr refuses this key from ${m[1] ? `the address ${m[1]}` : "this address"}: it is not in the Access Control of the key's user. Add it there (Vultr panel, the user of that key), every address this computer goes out from. Trying again without that fails the same way.`,
  },
  {
    // The API of Kubernetes (6443) and of Talos (50000) accept only adminCidrs.
    when: /dial tcp [^\s]*:(6443|50000)[^\n]*(i\/o timeout|timed out|deadline exceeded)|:(6443|50000)[^\n]*(i\/o timeout|context deadline exceeded)/i,
    say: (m) => `Port ${m[1] ?? m[3]} of the cluster did not answer. If its machines are on, the address this computer goes out with is probably not in adminCidrs of the spec (a new network, mobile data, a provider that alternates two): add every address used and plan again. A cluster created a minute ago may only still be starting.`,
  },
  {
    // The cluster keeps its own state: when its machines are gone, it cannot be read.
    when: /error loading state|Failed to load state|Error refreshing state/i,
    say: () => "The state of the cluster could not be read. It is kept in the cluster, so this happens when the cluster does not answer or its machines are gone. Run restore-state (restore_state_plan in the MCP): it says how old the copy on this computer is and whether the cluster answers. If it answers, do not restore: the fault is elsewhere, often adminCidrs.",
  },
];

/** The remedy of the first known error in that text, as a paragraph to put after it; empty when none is known. */
export function hintFor(text: string): string {
  for (const hint of HINTS) {
    const found = hint.when.exec(text);
    if (found) return `\n\n${hint.say(found)}`;
  }
  return "";
}
