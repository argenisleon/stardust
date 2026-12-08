import assert from "node:assert/strict";
import { test } from "node:test";
import { hintFor } from "../src/hints.js";

test("a DigitalOcean 403 on the cluster's own SSH key says which scope to add", () => {
  const raw = `Error: Error creating SSH Key: POST https://api.digitalocean.com/v2/account/keys: 403 (request "x") You are not authorized to perform this operation\n  with digitalocean_ssh_key.this`;
  assert.match(hintFor(raw), /ssh_key: create, read, delete.*providers\.digitalocean\.sshKeys/s);
  assert.equal(hintFor("Error: Error creating droplet: 422 something else"), "");
});

test("a missing permission names it and says how to replace the token, on DigitalOcean and Google Cloud", () => {
  const digitalocean = hintFor('Error: Error creating tag: POST https://api.digitalocean.com/v2/tags: 403 (request "x") You are missing the required permission tag:create');
  assert.match(digitalocean, /^\n\nThe token lacks the permission tag:create.*requirements lists.*credentials and run check.*what was already created stays/s);
  assert.match(hintFor("googleapi: Error 403: Required 'compute.firewalls.create' permission for 'projects/p/global/firewalls/x', forbidden"), /lacks the permission compute\.firewalls\.create/);
});

test("Vultr refusing an address names it and says not to try again", () => {
  assert.match(hintFor('{"error":"Unauthorized IP address: 203.0.113.9","status":401}'), /from the address 203\.0\.113\.9.*Access Control.*Trying again without that fails the same way/s);
  assert.match(hintFor("Error: 401 Unauthorized IP address"), /from this address/);
});

test("the cluster's API not answering points at adminCidrs, for Kubernetes and for Talos", () => {
  assert.match(hintFor("Unable to connect to the server: dial tcp 203.0.113.5:6443: i/o timeout"), /Port 6443 of the cluster did not answer.*adminCidrs/s);
  assert.match(hintFor('rpc error: code = DeadlineExceeded desc = context deadline exceeded: dial tcp 203.0.113.5:50000: i/o timeout'), /Port 50000/);
  // Refused, not timed out: the machine answered, so the firewall is not the reason.
  assert.equal(hintFor("dial tcp 203.0.113.5:6443: connect: connection refused"), "");
});

test("a state that cannot be read points at restore-state, and at not restoring when the cluster answers", () => {
  assert.match(hintFor("Error: error loading state: secrets \"tfstate-default-shop\" is forbidden"), /restore-state \(restore_state_plan in the MCP\).*If it answers, do not restore/s);
});
