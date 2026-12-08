import assert from "node:assert/strict";
import { test } from "bun:test";

test("a DigitalOcean 403 on the cluster's own SSH key says which scope to add", async () => {
  const { tofuHint } = await import("../src/engine.js");
  const raw = `Error: Error creating SSH Key: POST https://api.digitalocean.com/v2/account/keys: 403 (request "x") You are not authorized to perform this operation\n  with digitalocean_ssh_key.this`;
  assert.match(tofuHint(raw), /ssh_key: create, read, delete.*providers\.digitalocean\.sshKeys/s);
  assert.equal(tofuHint("Error: Error creating droplet: 422 something else"), "");
});
