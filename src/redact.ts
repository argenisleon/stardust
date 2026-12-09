/**
 * What is taken out of a log line before it leaves the cluster (telemetry-logs.ts) and again before
 * a line is shown (witness/logs-client.ts): the secrets apps print as Laravel and Node do. Each
 * pattern keeps its first group and puts `between`, REDACTED and `after` after it. They are written once, for
 * Vector's regular expressions (Rust) and JavaScript's alike: case is ignored in both.
 */
export const REDACTIONS: { pattern: string; between?: string; after?: string }[] = [
  // Authorization: Bearer <token>, Authorization: Basic <base64>.
  { pattern: String.raw`(authorization\s*[:=]\s*"?(?:bearer|basic|token)\s+)[^\s",;]+` },
  // A bearer token anywhere else.
  { pattern: String.raw`(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}` },
  // password=, token: and the like, in plain text, query strings and JSON ("password":"...").
  { pattern: String.raw`((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)"?\s*[=:]\s*"?)[^\s"&,;]+` },
  // user:password@ in a URL: mysql://root:secret@host.
  { pattern: String.raw`([a-zA-Z][a-zA-Z0-9+.-]*://[^\s:/@]+):[^\s@/]+@`, between: ":", after: "@" },
];

export const REDACTED = "[REDACTED]";

/** The same redaction in JavaScript. */
export function redact(line: string): string {
  return REDACTIONS.reduce((s, r) => s.replace(new RegExp(r.pattern, "gi"), (_m, keep: string) => `${keep}${r.between ?? ""}${REDACTED}${r.after ?? ""}`), line);
}
