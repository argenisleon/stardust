import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import tls from "node:tls";
import path from "node:path";
import { after, test } from "node:test";
import { pingKey } from "../src/monitor/check.js";
import { serverSource } from "../src/witness/server.js";
import { tempDir } from "./tmp.js";

const KEY = pingKey("pw");
const fixtures = path.resolve("test/fixtures");
const cert = readFileSync(path.join(fixtures, "test-tls.crt"), "utf8");
const key = readFileSync(path.join(fixtures, "test-tls.key"), "utf8");

/** An SMTP server over TLS that takes every message and keeps it. */
function fakeSmtp() {
  const mails: { auth: string; from: string; to: string; data: string }[] = [];
  const server = tls.createServer({ cert, key }, (sock) => {
    sock.setEncoding("utf8");
    const mail = { auth: "", from: "", to: "", data: "" };
    let buf = "";
    let inData = false;
    sock.write("220 fake ESMTP\r\n");
    sock.on("data", (d: string) => {
      buf += d;
      for (let i; (i = buf.indexOf("\r\n")) >= 0; ) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") { inData = false; mails.push({ ...mail }); sock.write("250 queued\r\n"); } else mail.data += `${line}\n`;
          continue;
        }
        const [verb] = line.split(" ");
        if (verb === "EHLO") sock.write("250-fake\r\n250 AUTH PLAIN\r\n");
        else if (verb === "AUTH") { mail.auth = Buffer.from(line.split(" ")[2]!, "base64").toString(); sock.write("235 ok\r\n"); }
        else if (verb === "MAIL") { mail.from = line; sock.write("250 ok\r\n"); }
        else if (verb === "RCPT") { mail.to = line; sock.write("250 ok\r\n"); }
        else if (verb === "DATA") { inData = true; sock.write("354 go\r\n"); }
        else if (verb === "QUIT") { sock.write("221 bye\r\n"); sock.end(); }
      }
    });
  });
  return new Promise<{ mails: typeof mails; port: number; close: () => void }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ mails, port: (server.address() as { port: number }).port, close: () => server.close() })));
}

const until = async (what: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; !what(); ) {
    if (Date.now() > end) throw new Error(`timed out; the server said:\n${log}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

const smtp = await fakeSmtp();
const notes: { topic: string; title: string; message: string }[] = [];
const ntfy = Bun.serve({ port: 0, fetch: async (req) => (notes.push((await req.json()) as never), new Response("ok")) });
const dir = tempDir("witness-server-");
writeFileSync(path.join(dir, "server.js"), serverSource());
const port = 20_000 + Math.floor(Math.random() * 20_000);
const child = Bun.spawn([process.execPath, path.join(dir, "server.js")], {
  env: {
    ...process.env,
    PORT: String(port), TICK_MS: "100", STATE_DIRECTORY: dir,
    TLS_CERT: path.join(fixtures, "test-tls.crt"), TLS_KEY: path.join(fixtures, "test-tls.key"),
    NODE_EXTRA_CA_CERTS: path.join(fixtures, "test-tls.crt"),
    PING_KEY: KEY, FROM: "stardust@alertas.example.com", TO: "ops@example.com",
    SMTP_URL: `smtps://user%40x:p%3Ass@127.0.0.1:${smtp.port}`,
    NTFY_URL: `http://127.0.0.1:${ntfy.port}/stardust-alerts`,
  },
  stdout: "pipe", stderr: "pipe",
});
let log = "";
for (const stream of [child.stdout, child.stderr]) void (async () => { for await (const chunk of stream) log += new TextDecoder().decode(chunk); })();
after(() => { child.kill(); smtp.close(); ntfy.stop(true); });

const base = `https://127.0.0.1:${port}`;
const call = (method: string, p: string, body?: unknown, auth = KEY) =>
  fetch(`${base}${p}`, { method, headers: { authorization: `Bearer ${auth}` }, body: body === undefined ? undefined : JSON.stringify(body), tls: { ca: cert } });

test("witness server: answers over TLS, and only with the key", async () => {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/health`, { tls: { ca: cert } })).ok) break; } catch (err) { if (i > 100) throw err; }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal((await call("GET", "/status", undefined, "wrong")).status, 403);
  assert.equal((await call("GET", "/status")).status, 200);
});

test("witness server: a cluster out of sync sends one email and one ntfy, and another when it is over", async () => {
  assert.equal((await call("POST", "/ping/a", { ok: false, detail: "PostgreSQL shop: la réplica b no está en sincronía" })).status, 200);
  await until(() => smtp.mails.length >= 1 && notes.length >= 1);
  const [mail] = smtp.mails;
  assert.equal(mail!.auth, "\0user@x\0p:ss");
  assert.equal(mail!.to, "RCPT TO:<ops@example.com>");
  assert.match(mail!.data, /Subject: =\?utf-8\?B\?/);
  const body = Buffer.from(mail!.data.split("\n\n")[1]!.replaceAll("\n", ""), "base64").toString();
  assert.match(body, /la réplica b no está en sincronía/);
  assert.deepEqual([notes[0]!.topic, notes[0]!.title], ["stardust-alerts", "[stardust] a: sin sincronía"]);

  // The same problem again: no second email.
  await call("POST", "/ping/a", { ok: false, detail: "otra vez" });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(smtp.mails.length, 1);

  await call("POST", "/ping/a", { ok: true, detail: "" });
  await until(() => notes.length >= 2);
  assert.equal(notes[1]!.title, "[stardust] a: resuelto");
  const status = (await (await call("GET", "/status")).json()) as { checks: { name: string; alerted: number }[] };
  assert.deepEqual(status.checks.map((c) => [c.name, c.alerted]), [["a", 0]]);
});

test("witness server: forgets a cluster, and sends a test alert", async () => {
  assert.equal((await call("DELETE", "/checks/a")).status, 200);
  const status = (await (await call("GET", "/status")).json()) as { checks: unknown[] };
  assert.equal(status.checks.length, 0);
  const res = await call("POST", "/test-alert");
  assert.equal(await res.text(), "sent");
});

test("witness monitor: finds the server, trusts only its certificate, and refuses another key", async () => {
  const { witnessMonitor } = await import("../src/monitor/witness.js");
  const w = { name: "t", provider: "vultr", region: "ewr" } as const;
  const monitor = witnessMonitor(w, "t.yaml", fetch, async () => ({ url: base, ca: cert }));
  assert.deepEqual(await monitor.deploy("pw"), { url: base, ca: cert });
  await assert.rejects(monitor.deploy("another"), /another STARDUST_BACKUP_PASSWORD/);
  const stranger = witnessMonitor(w, "t.yaml", fetch, async () => ({ url: base }));
  await assert.rejects(stranger.deploy("pw"), /does not answer/);
});
