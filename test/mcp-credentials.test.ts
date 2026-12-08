import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitationCompleteNotificationSchema, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { tempDir } from "./tmp.js";

const SPEC = readFileSync("examples/digitalocean-small.yaml", "utf8");
const PW = "a long credentials password";

/** The MCP server as the plugin starts it, with a home of its own. */
async function connect(capabilities: Record<string, unknown>) {
  const home = tempDir("stardust-mcp-");
  const client = new Client({ name: "test", version: "1" }, { capabilities });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !/TOKEN|PASSWORD|API_KEY/.test(k))) as Record<string, string>;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-env-file", "src/mcp.ts"], env: { ...env, STARDUST_HOME: home } }));
  return client;
}

const firstText = (result: any): string => result.content[0].text;

// Each test starts the MCP server as a process, twice in the second: more than the 5 s default when the suite runs in parallel.
const SERVER_TESTS = 30_000;

test("a client that opens links gets the page through elicitation, and is told when it is done", { timeout: SERVER_TESTS }, async () => {
  const client = await connect({ elicitation: { url: {} } });
  let completed = "";
  client.setNotificationHandler(ElicitationCompleteNotificationSchema, (n) => void (completed = n.params.elicitationId));
  let asked = "";
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    const params = req.params as { mode: string; url: string; elicitationId: string };
    assert.equal(params.mode, "url");
    asked = params.elicitationId;
    // What the person does in the browser, after the client opens the link.
    setTimeout(() => void fetch(params.url, { method: "POST", body: new URLSearchParams({ DIGITALOCEAN_TOKEN: "dop_v1_fake", STARDUST_SECRETS_PASSWORD: PW }) }), 50);
    return { action: "accept" };
  });
  try {
    const out = firstText(await client.callTool({ name: "credentials", arguments: { spec: SPEC } }));
    assert.match(out, /page is open in the user's browser/);
    assert.ok(!out.includes("http://"), "the link went to the client, not to the model");
    for (let i = 0; i < 50 && !completed; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(completed, asked, "the client is told the page was used");
    const req = firstText(await client.callTool({ name: "requirements", arguments: { spec: SPEC } }));
    assert.match(req, /DIGITALOCEAN_TOKEN \[saved\]/);
    assert.ok(!req.includes("dop_v1_fake"));
  } finally {
    await client.close();
  }
});

test("a client that declines opens nothing until the link is asked for, and one without elicitation gets the link to show", { timeout: SERVER_TESTS }, async () => {
  const declining = await connect({ elicitation: { url: {} } });
  declining.setRequestHandler(ElicitRequestSchema, async () => ({ action: "decline" }));
  try {
    assert.match(firstText(await declining.callTool({ name: "credentials", arguments: { spec: SPEC } })), /not opened; nothing was saved\. .*showLink: true/);
    // A client that refuses on its own, with nobody to ask (claude -p): the agent asks for the link to show.
    assert.match(firstText(await declining.callTool({ name: "credentials", arguments: { spec: SPEC, showLink: true } })), /http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}/);
  } finally {
    await declining.close();
  }
  const plain = await connect({});
  try {
    const out = firstText(await plain.callTool({ name: "credentials", arguments: { spec: SPEC } }));
    assert.match(out, /http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}/);
    assert.match(out, /Never ask for the tokens in the chat/);
  } finally {
    await plain.close();
  }
});
