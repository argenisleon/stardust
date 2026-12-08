import assert from "node:assert/strict";
import { test } from "node:test";
import { markTakeover, replaceRetired, supersedes, TOOK_OVER, TOOK_OVER_AT, type Db } from "../src/rejoin.js";

const tienda: Db = { name: "tienda", engine: "postgres" };
const ventas: Db = { name: "ventas", engine: "mysql" };
const takenFromA = { [TOOK_OVER]: "a", [TOOK_OVER_AT]: "2026-12-06T10:00:00.000Z" };

/** A cluster as kubectl sees it: each database's annotations, and whether a PostgreSQL one is a replica. */
function cluster(dbs: Record<string, { notes?: Record<string, string>; replica?: boolean }>) {
  const calls: string[] = [];
  const run = async (args: string[]) => {
    const line = args.join(" ");
    calls.push(line);
    const name = args[2] ?? "";
    if (args[0] === "get" && (args[1] === "clusters.postgresql.cnpg.io" || args[1] === "statefulset")) {
      const db = dbs[name];
      if (!db) return "";
      if (line.includes("jsonpath={.spec.replica.enabled}")) return db.replica ? "true" : "false";
      return JSON.stringify({ metadata: { annotations: db.notes ?? {} } });
    }
    if (line.startsWith("get pvc -n databases -l cnpg.io/cluster=tienda")) return "tienda-1 tienda-2";
    if (line.startsWith("get pvc ")) return `pv-${name}`;
    return "";
  };
  return { calls, run };
}

test("supersedes: only a mark naming this cluster, newer than this one's own", () => {
  assert.equal(supersedes({ from: "a", at: "2026-12-06T10:00:00Z" }, undefined, "a"), true);
  assert.equal(supersedes({ from: "c", at: "2026-12-06T10:00:00Z" }, undefined, "a"), false);
  assert.equal(supersedes(undefined, undefined, "a"), false);
  // b took over from a, then a took over back from b: b's old mark must not delete a's databases.
  assert.equal(supersedes({ from: "a", at: "2026-12-06T10:00:00Z" }, { from: "b", at: "2026-12-07T10:00:00Z" }, "a"), false);
  assert.equal(supersedes({ from: "a", at: "2026-12-08T10:00:00Z" }, { from: "b", at: "2026-12-07T10:00:00Z" }, "a"), true);
});

test("failover marks each database it promoted with the cluster it took over from, and when", async () => {
  const b = cluster({});
  await markTakeover(b.run, [tienda, ventas], "a", new Date("2026-12-06T10:00:00Z"));
  assert.deepEqual(b.calls, [
    `annotate clusters.postgresql.cnpg.io tienda -n databases --overwrite ${TOOK_OVER}=a ${TOOK_OVER_AT}=2026-12-06T10:00:00.000Z`,
    `annotate statefulset ventas -n databases --overwrite ${TOOK_OVER}=a ${TOOK_OVER_AT}=2026-12-06T10:00:00.000Z`,
  ]);
});

test("the old main cluster's databases go, disks included, when the new main one took over from it", async () => {
  const a = cluster({ tienda: {}, ventas: {} });
  const b = cluster({ tienda: { notes: takenFromA }, ventas: { notes: takenFromA } });
  const lines = await replaceRetired("a", a.run, { name: "b", run: b.run }, [tienda, ventas], () => {}, true);
  assert.equal(lines.length, 2);
  const changes = a.calls.filter((c) => /^(patch|delete)/.test(c));
  assert.deepEqual(changes, [
    'patch pv pv-tienda-1 --type=merge -p {"spec":{"persistentVolumeReclaimPolicy":"Delete"}}',
    'patch pv pv-tienda-2 --type=merge -p {"spec":{"persistentVolumeReclaimPolicy":"Delete"}}',
    "delete clusters.postgresql.cnpg.io tienda -n databases --ignore-not-found --wait=true --timeout=10m",
    "delete pvc tienda-1 tienda-2 -n databases --ignore-not-found --wait=true --timeout=10m",
    'patch pv pv-data-ventas-0 --type=merge -p {"spec":{"persistentVolumeReclaimPolicy":"Delete"}}',
    "delete statefulset ventas -n databases --ignore-not-found --wait=true --timeout=10m",
    "delete pvc data-ventas-0 -n databases --ignore-not-found --wait=true --timeout=10m",
  ]);
  assert.ok(!b.calls.some((c) => /^(patch|delete|annotate)/.test(c)), "nothing changes in the main cluster");
});

test("nothing is deleted without the mark, with a mark for another cluster, or when the copy already follows", async () => {
  const none = (a: ReturnType<typeof cluster>) => !a.calls.some((c) => /^(patch|delete)/.test(c));
  const unmarked = cluster({ tienda: {}, ventas: {} });
  assert.deepEqual(await replaceRetired("a", unmarked.run, { name: "b", run: cluster({ tienda: {}, ventas: {} }).run }, [tienda, ventas], () => {}, true), []);
  assert.ok(none(unmarked));

  const other = cluster({ tienda: {} });
  await replaceRetired("a", other.run, { name: "b", run: cluster({ tienda: { notes: { ...takenFromA, [TOOK_OVER]: "c" } } }).run }, [tienda], () => {}, true);
  assert.ok(none(other));

  const following = cluster({ tienda: { replica: true }, ventas: { notes: { "stardust.dev/cloned": "true" } } });
  const marked = cluster({ tienda: { notes: takenFromA }, ventas: { notes: takenFromA } });
  await replaceRetired("a", following.run, { name: "b", run: marked.run }, [tienda, ventas], () => {}, true);
  assert.ok(none(following));

  // A MySQL copy half made by an earlier apply is marked as one: that apply goes on with it.
  const halfway = cluster({ ventas: { notes: { "stardust.dev/replica-of": "b/ventas" } } });
  await replaceRetired("a", halfway.run, { name: "b", run: marked.run }, [ventas], () => {}, true);
  assert.ok(none(halfway));

  const missing = cluster({});
  assert.deepEqual(await replaceRetired("a", missing.run, { name: "b", run: marked.run }, [tienda, ventas], () => {}, true), []);
});

test("a newer takeover here keeps this cluster's databases, whatever the other's old mark says", async () => {
  const a = cluster({ tienda: { notes: { [TOOK_OVER]: "b", [TOOK_OVER_AT]: "2026-12-07T10:00:00.000Z" } } });
  const b = cluster({ tienda: { notes: takenFromA } });
  assert.deepEqual(await replaceRetired("a", a.run, { name: "b", run: b.run }, [tienda], () => {}, true), []);
  assert.ok(!a.calls.some((c) => /^(patch|delete)/.test(c)));
});

test("a MySQL copy that a failover promoted here goes too, once the other cluster took over back", async () => {
  // b was promoted on the 6th; a took over back on the 8th, so b's copy is from before that.
  const promoted = { "stardust.dev/replica-of": "a/ventas", "stardust.dev/cloned": "true", "stardust.dev/promoted": "true", ...takenFromA };
  const b = cluster({ ventas: { notes: promoted } });
  const a = cluster({ ventas: { notes: { [TOOK_OVER]: "b", [TOOK_OVER_AT]: "2026-12-08T10:00:00.000Z" } } });
  assert.equal((await replaceRetired("b", b.run, { name: "a", run: a.run }, [ventas], () => {}, true)).length, 1);
  assert.ok(b.calls.includes("delete statefulset ventas -n databases --ignore-not-found --wait=true --timeout=10m"));
});
