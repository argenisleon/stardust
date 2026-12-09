import assert from "node:assert/strict";
import { test } from "node:test";
import { databaseManifests as mysqlManifests, MYSQL } from "../src/mysql.js";
import { databaseManifests as postgresManifests } from "../src/postgres.js";
import { currentMysqlSlow, keepMysqlSlow, keepPostgresSlow, mysqlSlowPatch, SLOW } from "../src/slow-queries.js";
import { parseSpec } from "../src/spec.js";

type Obj = Record<string, any>;
const statefulSet = (objs: Obj[]) => objs.find((o) => o.kind === "StatefulSet")!;

test("the spec takes slowQueries in seconds for MySQL and PostgreSQL; off without it", () => {
  const spec = parseSpec(`
name: shop
provider: digitalocean
region: nyc3
adminCidrs: ['203.0.113.7/32']
controlPlane: {}
pools: [{ name: web, size: small, count: 2 }]
platform: { storage: true, mysql: [{ name: appdb, size: 10, slowQueries: 2 }], postgres: [{ name: pg, size: 10, slowQueries: 0.5 }] }
`);
  assert.equal(spec.platform!.mysql[0]!.slowQueries, 2);
  assert.equal(spec.platform!.postgres[0]!.slowQueries, 0.5);
});

test("MySQL with slowQueries: its slow log on a folder of the pod, and a container that prints it", () => {
  const off = statefulSet(mysqlManifests({ name: "appdb", size: 10 }, "p", "r")).spec.template.spec;
  assert.equal(off.containers.length, 1);
  assert.ok(!off.containers[0].args.some((a: string) => a.includes("slow")));
  const on = statefulSet(mysqlManifests({ name: "appdb", size: 10, slowQueries: 2 }, "p", "r")).spec.template.spec;
  assert.deepEqual(on.containers[0].args.slice(-3), ["--slow-query-log=ON", "--long-query-time=2", `--slow-query-log-file=${SLOW.file}`]);
  const tail = on.containers.find((c: Obj) => c.name === SLOW.container);
  assert.equal(tail.image, MYSQL.image, "the image already on the node");
  assert.match(tail.command[2], /tail -n 0 -F \/var\/log\/mysql-slow\/slow\.log/);
  assert.doesNotMatch(tail.command[2], /touch/, "a file made by root could not be written by mysqld");
  assert.ok(on.volumes.some((v: Obj) => v.name === SLOW.volume && v.emptyDir));
});

test("a running MySQL: turned on, changed or off with one patch that keeps its other arguments; nothing when it is as the spec says", async () => {
  const set = (args: string[], sidecar: boolean) => ({ spec: { template: { spec: { containers: [{ name: "mysql", args }, ...(sidecar ? [{ name: SLOW.container }] : [])] } } } });
  const base = ["--character-set-server=utf8mb4", "--server-id=7"];
  const patchOn = mysqlSlowPatch(set(base, false), 3, "img") as Obj;
  assert.deepEqual(patchOn.spec.template.spec.containers[0].args, [...base, "--slow-query-log=ON", "--long-query-time=3", `--slow-query-log-file=${SLOW.file}`]);
  const running = set([...base, "--slow-query-log=ON", "--long-query-time=3", `--slow-query-log-file=${SLOW.file}`], true);
  assert.equal(currentMysqlSlow(running), 3);
  const patchOff = mysqlSlowPatch(running, undefined, "img") as Obj;
  assert.deepEqual(patchOff.spec.template.spec.containers[0].args, base);
  assert.deepEqual(patchOff.spec.template.spec.containers[1], { name: SLOW.container, $patch: "delete" });

  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    return args[0] === "get" ? JSON.stringify(running) : "";
  };
  assert.equal(await keepMysqlSlow({ name: "appdb", slowQueries: 3 }, "img", run), undefined);
  assert.equal(calls.length, 1);
  assert.match((await keepMysqlSlow({ name: "appdb" }, "img", run))!, /restarted without its slow query log/);
  assert.ok(calls.some((c) => c[0] === "patch" && c.includes("--type=strategic")));
  assert.ok(calls.some((c) => c[0] === "rollout"));
});

test("PostgreSQL: log_min_duration_statement in milliseconds, changed on a running one without a restart", async () => {
  const cluster = (objs: Obj[]) => objs.find((o) => o.kind === "Cluster")!;
  assert.equal(cluster(postgresManifests({ name: "pg", size: 10, instances: 2, slowQueries: 0.5 }, "pg-x")).spec.postgresql.parameters.log_min_duration_statement, "500");
  assert.equal(cluster(postgresManifests({ name: "pg", size: 10, instances: 2 }, "pg-x")).spec.postgresql.parameters.log_min_duration_statement, undefined);
  const calls: string[][] = [];
  const run = (now: string) => async (args: string[]) => {
    calls.push(args);
    return args[0] === "get" ? now : "";
  };
  assert.equal(await keepPostgresSlow({ name: "pg", slowQueries: 2 }, run("2000")), undefined);
  assert.match((await keepPostgresSlow({ name: "pg", slowQueries: 2 }, run("")))!, /slower than 2 s/);
  assert.match((await keepPostgresSlow({ name: "pg" }, run("2000")))!, /no longer logs/);
  assert.ok(calls.some((c) => c[0] === "patch" && c.at(-1)!.includes('"log_min_duration_statement":null')));
});
