/**
 * What app_logs does to each line before it leaves the cluster's side (app-logs.ts): values that look like
 * secrets become "…", and the heuristic that says which lines are errors. Both are guesses from the text:
 * a secret written in a shape none of these patterns knows still passes, which is why reading logs is not a
 * viewer's right through the gateway (access.ts).
 */

export const HIDDEN = "…";

/** Names whose value is a secret: DB_PASSWORD, access_token, X-Api-Key, APP_KEY, client_secret. */
const NAME = String.raw`(?<![\w.-])[\w.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|key|credential|signature)[\w.-]*`;
/** A value: quoted, or up to a separator. */
const VALUE = String.raw`("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s&"',;)}\]]+)`;

/** The value behind its quotes, kept around the "…" so JSON stays JSON. */
const hideValue = (value: string): string => {
  const q = value[0];
  return q === '"' || q === "'" ? `${q}${HIDDEN}${q}` : HIDDEN;
};

const RULES: [RegExp, (...m: string[]) => string][] = [
  // -----BEGIN RSA PRIVATE KEY----- … on one line (multi-line keys lose their body to the base64 rule below).
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, () => `-----BEGIN PRIVATE KEY-----${HIDDEN}`],
  // Authorization: Bearer x, Authorization: Basic x, "authorization":"x".
  [/(authorization["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|digest)\s+)?[^\s"',;]+/gi, (_m, head, scheme) => `${head}${scheme ? `${scheme} ` : ""}${HIDDEN}`],
  [/\b(bearer)\s+[\w.~+/=-]{8,}/gi, (_m, scheme) => `${scheme} ${HIDDEN}`],
  // Cookie: laravel_session=…; XSRF-TOKEN=… (the whole value: every cookie may be a session).
  [/((?:set-)?cookie["']?\s*[:=]\s*)[^\r\n"]+/gi, (_m, head) => `${head}${HIDDEN}`],
  // mysql://app:pw@host, redis://:pw@host, postgresql://u:pw@h.
  [/([a-z][a-z0-9+.-]*:\/\/[^:/@\s]*):([^@\s/]+)@/gi, (_m, head) => `${head}:${HIDDEN}@`],
  // password=x, "token": "x", 'key' => 'x', DB_PASSWORD: x, ?access_token=x&.
  [new RegExp(String.raw`(["']?${NAME}["']?\s*(?:=>|[:=])\s*)${VALUE}`, "gi"), (_m, head, value) => `${head}${hideValue(value!)}`],
  // Keys with a shape of their own, wherever they appear.
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, () => HIDDEN],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_\w{30,}|\bxox[abprs]-[\w-]{10,}|\b[sr]k_(?:live|test)_\w{10,}|\bsdt_[0-9a-f]{12}_[\w-]{20,}/g, () => HIDDEN],
  // JWTs.
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, () => HIDDEN],
];

/**
 * One line with its secrets hidden: by their shape, and every value in `known` (the app's own secret
 * values, read from the cluster) wherever it appears.
 */
export function redact(line: string, known: readonly string[] = []): string {
  let out = line;
  for (const value of known) if (out.includes(value)) out = out.split(value).join(HIDDEN);
  for (const [re, to] of RULES) out = out.replace(re, to as (...m: string[]) => string);
  return out;
}

/** The names of variables whose values app_logs hides wherever they appear, besides URLs with a password. */
const SECRET_NAME = /password|passwd|pwd|secret|token|key|credential|signature|uri|url|dsn/i;

/** The values of a secret worth hiding by value: the secret-looking ones, long enough not to hide ordinary words. */
export function knownSecretValues(data: Record<string, string>): string[] {
  return Object.entries(data)
    .filter(([name, value]) => SECRET_NAME.test(name) && value.length >= 6 && !/^\d+$/.test(value))
    .map(([, value]) => value)
    // The longest first, so a password inside a URL that is also kept goes with the URL.
    .sort((a, b) => b.length - a.length);
}

/** Lines that look like errors, in the usual logs of Laravel, PHP, Node, Python, Go, nginx and the databases. */
const ERROR = /ERROR|FATAL|CRITICAL|PANIC|Exception|Error\b|\bpanic:|Traceback|\b(?:level|severity)=["']?(?:error|fatal|crit|critical)\b|"(?:level|severity)"\s*:\s*(?:"(?:error|fatal|crit|critical)"|50|60)|\[(?:error|crit|alert|emerg)\]|PHP (?:Fatal|Parse) error|\[ERROR\]/;
/** What follows an error and belongs to it: a stack trace. */
const TRACE = /^\s+at |^#\d+ |^\s+File "|^Stack trace:|^\s*\.\.\. \d+ more|^goroutine \d+|^\s+\S+\.go:\d+/;

/** The error lines and the stack traces under them; heuristic (docs/apps.md). */
export function errorLines<T extends { text: string }>(lines: readonly T[]): T[] {
  const out: T[] = [];
  let inError = false;
  for (const l of lines) {
    if (ERROR.test(l.text)) inError = true;
    else if (!(inError && TRACE.test(l.text))) inError = false;
    if (inError) out.push(l);
  }
  return out;
}
