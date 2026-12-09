import assert from "node:assert/strict";
import { test } from "node:test";
import { fitLines, logTarget, parseLogLines, readLogs } from "../src/app-logs.js";
import { errorLines, HIDDEN, knownSecretValues, redact } from "../src/log-redact.js";
import { parseSpec } from "../src/spec.js";

const spec = parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ['203.0.113.7/32']
controlPlane: {}
pools: [{ name: web, size: small, count: 2 }]
apps:
  - { name: web, image: ghcr.io/acme/web:latest, port: 8080, database: appdb, redis: queue }
  - { name: scheduler, image: ghcr.io/acme/web:latest, replicas: 1 }
platform:
  storage: true
  mysql: [{ name: appdb, size: 10 }]
  postgres: [{ name: pg, size: 10 }]
  redis: [{ name: queue }]
`);

// Lines as Laravel, PHP, Node and the databases write them, with the secrets each tends to leak.
const LEAKS: [string, string, string][] = [
  ["Laravel connection error", "[2026-12-08 10:00:01] production.ERROR: SQLSTATE[HY000] [2002] Connection refused (Connection: mysql, SQL: select * from users) {\"exception\":\"[object] (PDOException(code: 2002)\",\"password\":\"s3cr3t-Pa55\"}", "s3cr3t-Pa55"],
  ["env dump", "DB_PASSWORD=hunter2hunter2 DB_HOST=appdb.databases.svc.cluster.local", "hunter2hunter2"],
  ["Laravel APP_KEY", "APP_KEY=base64:q1w2e3r4t5y6u7i8o9p0asdfghjklzxcvbnm1234567=", "base64:q1w2e3r4t5y6u7i8o9p0"],
  ["query string token", "GET /api/reset?email=a%40b.com&token=9f8e7d6c5b4a3210&x=1 HTTP/1.1 200", "9f8e7d6c5b4a3210"],
  ["Authorization header", "Authorization: Bearer abcdef1234567890abcdef", "abcdef1234567890abcdef"],
  ["Authorization in JSON", "{\"headers\":{\"authorization\":\"Basic dXNlcjpwYXNzd29yZA==\"}}", "dXNlcjpwYXNzd29yZA=="],
  ["Node axios config", "AxiosError: Request failed { headers: { 'X-Api-Key': 'live_4f9a8b7c6d5e' } }", "live_4f9a8b7c6d5e"],
  ["PHP array", "array ( 'secret' => 'whsec_abc123def456', 'mode' => 'live' )", "whsec_abc123def456"],
  ["MySQL URL", "Error: connect ECONNREFUSED mysql://app:Zx9-pass-Q@appdb.databases.svc:3306/app", "Zx9-pass-Q"],
  ["Redis URL without user", "Redis connection to redis://:Rp4ss-word@queue.databases.svc:6379/0 failed", "Rp4ss-word"],
  ["AWS key", "S3 upload with AKIAIOSFODNN7EXAMPLE failed", "AKIAIOSFODNN7EXAMPLE"],
  ["AWS secret", "aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
  ["GitHub token", "git clone https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/acme/x", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
  ["JWT", "verify eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U failed", "dozjgNryP4J3jVmNHl0w5N"],
  ["Cookie", "Cookie: XSRF-TOKEN=eyJpdiI6; laravel_session=abc123sessionvalue", "abc123sessionvalue"],
  ["logfmt", "time=2026-12-08T10:00:00Z level=error msg=\"login failed\" api_key=k-123456789", "k-123456789"],
];

for (const [what, line, secret] of LEAKS) {
  test(`redaction hides the secret of: ${what}`, () => {
    const out = redact(line);
    assert.ok(!out.includes(secret), out);
    assert.ok(out.includes(HIDDEN), out);
  });
}

test("redaction keeps what is not a secret readable", () => {
  for (const line of [
    "[2026-12-08 10:00:01] production.ERROR: Call to undefined method App\\Models\\User::foo() at /var/www/app/Http/Controllers/HomeController.php:21",
    "Server listening on port 3000",
    "SQLSTATE[23000]: Integrity constraint violation: 1062 Duplicate entry 'a@b.com' for key 'users_email_unique'",
    "GET /login 200 12ms",
  ]) assert.equal(redact(line), line);
  // JSON stays JSON.
  assert.equal(redact('{"user":"ana","password":"x1"}'), '{"user":"ana","password":"…"}');
});

test("the app's own secret values are hidden wherever they appear, ordinary values are not", () => {
  const known = knownSecretValues({ DB_PASSWORD: "plain-words-pw", APP_ENV: "production", DB_PORT: "3306", STRIPE_SECRET: "rk", DATABASE_URL: "mysql://app:plain-words-pw@h/app" });
  assert.deepEqual(known, ["mysql://app:plain-words-pw@h/app", "plain-words-pw"]);
  const out = redact("PDO said: access denied with plain-words-pw for production.ERROR", known);
  assert.equal(out, "PDO said: access denied with … for production.ERROR");
});

test("errors: error lines of each framework and the stack traces under them, not the rest", () => {
  const lines = [
    "Server listening on port 3000",
    "[2026-12-08 10:00:01] production.ERROR: Undefined variable $user",
    "Stack trace:",
    "#0 /var/www/vendor/laravel/framework/src/Illuminate/Foundation/Bootstrap/HandleExceptions.php(255): handleError()",
    "GET / 500",
    "TypeError: Cannot read properties of undefined (reading 'id')",
    "    at handler (/app/server.js:12:5)",
    "PHP Fatal error:  Uncaught Error: Class \"Redis\" not found",
    "level=error msg=\"queue failed\"",
    '{"level":"error","msg":"boom"}',
    "panic: runtime error: index out of range",
    "Traceback (most recent call last):",
    "2026/12/08 10:00:00 [error] 7#7: *1 connect() failed",
    "0 errors, all good",
    "INFO Processing jobs",
  ].map((text) => ({ text }));
  const got = errorLines(lines).map((l) => l.text);
  assert.ok(!got.includes("Server listening on port 3000"));
  assert.ok(!got.includes("GET / 500"));
  assert.ok(!got.includes("0 errors, all good"));
  assert.ok(!got.includes("INFO Processing jobs"));
  assert.equal(got.length, lines.length - 4, got.join("\n"));
});

test("targets: apps, the databases and Redis of the platform, the deployer; an unknown name lists the known ones", () => {
  assert.deepEqual(logTarget(spec, "web"), { what: "app 'web'", namespace: "stardust-apps", selector: "stardust.dev/app=web", secrets: ["web-env"], kind: "app" });
  assert.equal(logTarget(spec, "appdb").selector, "stardust.dev/mysql=appdb");
  assert.equal(logTarget(spec, "pg").selector, "cnpg.io/cluster=pg");
  assert.equal(logTarget(spec, "queue").selector, "stardust.dev/redis=queue");
  assert.equal(logTarget(spec, "deployer").selector, "app.kubernetes.io/name=stardust-deployer");
  assert.throws(() => logTarget(spec, "nope"), /web, scheduler, appdb, pg, queue, deployer/);
});

test("timestamps are split from the text; a line without one keeps its text", () => {
  assert.deepEqual(parseLogLines("2026-12-08T10:00:00.123456789Z hello world\n\nno time\n", "p"), [
    { at: "2026-12-08T10:00:00.123456789Z", source: "p", text: "hello world" },
    { at: "", source: "p", text: "no time" },
  ]);
});

test("the cap keeps the newest lines and counts the ones left out", () => {
  const { kept, cut } = fitLines(["a".repeat(10), "b".repeat(10), "c".repeat(10)], 25);
  assert.deepEqual(kept, ["b".repeat(10), "c".repeat(10)]);
  assert.equal(cut, 1);
});

/** A cluster with two replicas of web, one that crashed twice. */
function fakeCluster(calls: string[][]) {
  const pod = (name: string, restarts: number) => ({
    metadata: { name },
    spec: { containers: [{ name: "app" }] },
    status: { phase: "Running", containerStatuses: [{ name: "app", restartCount: restarts, ...(restarts ? { lastState: { terminated: { reason: "Error", exitCode: 255, finishedAt: "2026-12-08T10:00:03Z" } } } : {}) }] },
  });
  const logs: Record<string, string> = {
    "web-a": "2026-12-08T10:00:02.000000000Z GET / 200\n2026-12-08T10:00:04.000000000Z production.ERROR: boom with hunter2hunter2\n",
    "web-b": "2026-12-08T10:00:01.000000000Z Server listening on port 8080\n2026-12-08T10:00:03.000000000Z GET /login?token=abcdef123456 200\n",
  };
  return async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "get" && args[1] === "pods") return JSON.stringify({ items: [pod("web-a", 2), pod("web-b", 0)] });
    if (args[0] === "get" && args[1] === "secret") return JSON.stringify({ data: { DB_PASSWORD: Buffer.from("hunter2hunter2").toString("base64") } });
    if (args.includes("--previous") && args[1] === "web-b") throw new Error('kubectl logs failed: previous terminated container "app" in pod "web-b" not found');
    return logs[args[1]!] ?? "";
  };
}

test("logs of an app: every pod merged in time order, labelled, secrets hidden, restarts said", async () => {
  const calls: string[][] = [];
  const out = await readLogs(fakeCluster(calls), spec, { app: "web" });
  const body = out.split("\n").filter((l) => l.startsWith("2026-"));
  assert.deepEqual(body.map((l) => l.split("  ")[0]!.split(" ").pop()), ["web-b", "web-a", "web-b", "web-a"]);
  assert.ok(!out.includes("hunter2hunter2") && !out.includes("abcdef123456"), out);
  assert.match(out, /web-a: restarted 2 time\(s\), last exit 255 \(Error\) at 2026-12-08T10:00:03Z/);
  assert.match(out, /previous: true/);
  const logCall = calls.find((c) => c[0] === "logs")!;
  assert.ok(logCall.includes("--tail=200") && logCall.includes("--timestamps") && logCall.includes("stardust-apps"));
});

test("logs with filters: since, errors and grep apply after redaction; previous says which pod did not restart", async () => {
  const calls: string[][] = [];
  const errs = await readLogs(fakeCluster(calls), spec, { app: "web", errors: true, since: "15m" });
  assert.equal(errs.split("\n").filter((l) => l.startsWith("2026-")).length, 1);
  assert.ok(calls.some((c) => c.includes("--since=15m") && c.includes("--tail=-1")), "with a filter the whole window is read");
  // The hidden value cannot be found by searching for it.
  const probe = await readLogs(fakeCluster([]), spec, { app: "web", grep: "hunter2" });
  assert.match(probe, /\(no lines\)/);
  const prev = await readLogs(fakeCluster([]), spec, { app: "web", previous: true });
  assert.match(prev, /web-b: it has not restarted/);
});

test("bad options and an app without pods are said plainly", async () => {
  await assert.rejects(readLogs(fakeCluster([]), spec, { app: "web", since: "yesterday" }), /since must be/);
  const none = await readLogs(async (args) => (args[1] === "pods" ? JSON.stringify({ items: [] }) : ""), spec, { app: "scheduler" });
  assert.match(none, /app 'scheduler' has no pods/);
});

test("parseLogLines drops the terminal colours some apps print", () => {
  const esc = String.fromCharCode(27);
  const raw = `2026-12-09T03:06:19.890Z ${esc}[32m[Nest] 1  - ${esc}[39m12/09/2026 ${esc}[32m    LOG${esc}[39m ${esc}[38;5;3m[NestApplication] ${esc}[39mstarted\n`;
  assert.equal(parseLogLines(raw, "p")[0]!.text, "[Nest] 1  - 12/09/2026     LOG [NestApplication] started");
});

test("with errors or grep the filter reads further back and keeps the last matching lines, not the last lines read", async () => {
  const calls: string[][] = [];
  const out = await readLogs(fakeCluster(calls), spec, { app: "web", grep: "GET", lines: 1 });
  const tails = calls.filter((c) => c[0] === "logs").map((c) => c.find((a) => a.startsWith("--tail="))!);
  assert.deepEqual([...new Set(tails)], ["--tail=20000"]);
  // One matching line per container: web-a's GET / and web-b's GET /login, not their last lines.
  const body = out.split("\n").filter((l) => l.startsWith("2026-"));
  assert.deepEqual(body.map((l) => /GET \S+/.exec(l)?.[0]), ["GET /", "GET /login?token=…"]);
  assert.match(out, /the last 1 matching lines per container \(of its last 20,000\)/);
  // With since the whole window is read.
  const windowed: string[][] = [];
  await readLogs(fakeCluster(windowed), spec, { app: "web", errors: true, since: "1h" });
  assert.ok(windowed.filter((c) => c[0] === "logs").every((c) => c.includes("--tail=-1") && c.includes("--since=1h")));
});
