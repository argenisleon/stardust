import assert from "node:assert/strict";
import { test } from "node:test";
import { EngineError, errorReason, retryUnreachable, tofuDestroy } from "../src/engine.js";

const flaky = (failures: number, message: string) => {
  let calls = 0;
  const attempt = async () => {
    calls++;
    if (calls <= failures) throw new EngineError(message);
    return "ok";
  };
  return { attempt, calls: () => calls };
};

test("a connection that did not get through is tried again, and waits between tries", async () => {
  const waited: number[] = [];
  const sleep = async (ms: number) => void waited.push(ms);
  const dropped = flaky(2, "kubectl apply failed: Unable to connect to the server: dial tcp 167.99.49.181:6443: connectex: A connection attempt failed");
  assert.equal(await retryUnreachable(dropped.attempt, [1, 2, 3], sleep), "ok");
  assert.equal(dropped.calls(), 3);
  assert.deepEqual(waited, [1, 2]);
});

test("apply is tried again when it could not fetch the schema it validates against: nothing was sent yet", async () => {
  // Found on DigitalOcean, from a network that drops a share of connections.
  const schema = flaky(1, 'kubectl apply failed: error: error validating "STDIN": error validating data: Get "https://201.79.48.149:6443/openapi/v2?timeout=32s": read tcp 192.168.3.5:49371->201.79.48.149:6443: wsarecv: A connection attempt failed because the connected party did not properly respond after a period of time');
  assert.equal(await retryUnreachable(schema.attempt, [1], async () => {}), "ok");
  assert.equal(schema.calls(), 2);
  // A manifest the cluster found wrong is not the network.
  const invalid = flaky(1, 'kubectl apply failed: error: error validating "STDIN": error validating data: ValidationError(Deployment.spec): unknown field "replica"');
  await assert.rejects(retryUnreachable(invalid.attempt, [1], async () => {}), /unknown field/);
  assert.equal(invalid.calls(), 1);
});

test("it gives up after the last wait, and never repeats a request the cluster answered", async () => {
  const sleep = async () => {};
  const down = flaky(10, "tofu init failed:\nError: Get \"https://1.2.3.4:6443/api\": dial tcp 1.2.3.4:6443: i/o timeout");
  await assert.rejects(retryUnreachable(down.attempt, [1, 1], sleep), /i\/o timeout/);
  assert.equal(down.calls(), 3);

  const refused = flaky(1, "kubectl delete failed: Error from server (Forbidden): pods is forbidden");
  await assert.rejects(retryUnreachable(refused.attempt, [1, 1], sleep), /Forbidden/);
  assert.equal(refused.calls(), 1);

  let other = 0;
  await assert.rejects(retryUnreachable(async () => { other++; throw new Error("dial tcp: a bug, not the network"); }, [1], sleep));
  assert.equal(other, 1, "only errors of running a command");
});

test("a warning shows the line of a tofu error that says why, not only its header", () => {
  const tofuError = new EngineError("tofu init failed:\n\nError: Failed to get existing workspaces: connection refused\n\nmore detail");
  assert.equal(errorReason(tofuError), "tofu init failed: Error: Failed to get existing workspaces: connection refused");
  assert.equal(errorReason(new Error("kubectl not found")), "kubectl not found");
  assert.equal(errorReason(new Error("tofu init failed:\nsomething odd")), "tofu init failed: something odd");
});

test("a destroy that fails because Vultr has not freed the reserved address yet is run again until it finishes", async () => {
  const waited: number[] = [];
  const asked: string[][] = [];
  const fakeTofu = async (_dir: string, args: string[]) => {
    asked.push(args);
    if (asked.length <= 2) throw new EngineError("tofu destroy failed:\nError: error destroying Reserved IP (abc): {\"error\":\"The server must be closed to detach this IP because it is being used as the main IP.\",\"status\":400}");
    return "Destroy complete! Resources: 1 destroyed.";
  };
  assert.equal(await tofuDestroy("dir", fakeTofu, [15, 15, 15], async (ms) => void waited.push(ms)), "Destroy complete! Resources: 1 destroyed.");
  assert.equal(asked.length, 3);
  assert.deepEqual(waited, [15, 15]);
  assert.equal(asked[0]![0], "destroy");
});

test("a destroy that fails for anything else fails at once, and one that keeps failing stops after the waits", async () => {
  const other = flaky(5, "tofu destroy failed:\nError: 403 Forbidden");
  await assert.rejects(tofuDestroy("dir", other.attempt, [1, 1], async () => {}), /403 Forbidden/);
  assert.equal(other.calls(), 1);

  const stuck = flaky(5, "The server must be closed to detach this IP because it is being used as the main IP.");
  await assert.rejects(tofuDestroy("dir", stuck.attempt, [1, 1], async () => {}), /main IP/);
  assert.equal(stuck.calls(), 3);
});
