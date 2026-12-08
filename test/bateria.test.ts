import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { isCacheText, parseCache } from "../src/cache/spec.js";
import { requirements } from "../src/requirements.js";
import { parseSpec } from "../src/spec.js";
import { parseWitness } from "../src/witness/spec.js";

const DIR = "examples/bateria";
const read = (f: string) => readFileSync(`${DIR}/${f}`, "utf8");
const files = readdirSync(DIR).filter((f) => f.endsWith(".yaml"));
const isWitness = (text: string) => /^witness:\s*$/m.test(text);
const clusters = files.filter((f) => !isCacheText(read(f)) && !isWitness(read(f)));

test("the specs of the battery are valid, and every spec one of them names is there", () => {
  for (const f of files) {
    const text = read(f);
    if (isCacheText(text)) parseCache(text);
    else if (isWitness(text)) parseWitness(text);
  }
  for (const f of clusters) {
    const s = parseSpec(read(f));
    assert.ok(requirements(s)[0]!.permissions.length, f);
    const monitor = typeof s.monitor === "object" ? [s.monitor.witness] : [];
    const traffic = typeof s.pair?.traffic === "object" ? s.pair.traffic.witness : [];
    const named = [s.cache, s.platform?.telemetry?.witness, s.pair?.with, ...monitor, ...traffic].filter((p): p is string => !!p);
    for (const p of named) assert.ok(files.includes(p), `${f} names ${p}`);
  }
});

test("docs/bateria.md names every spec of the battery, and no other", () => {
  const doc = readFileSync("docs/bateria.md", "utf8");
  for (const f of files) assert.ok(doc.includes(`\`${f}\``), `${f} is not in docs/bateria.md`);
  const inDoc = new Set([...doc.matchAll(/`((?:bat-[a-z]+|cache|testigo(?:-[a-z]+)?)\.yaml)`/g)].map((m) => m[1]!));
  for (const f of inDoc) assert.ok(files.includes(f), `docs/bateria.md names ${f}, which is not in ${DIR}`);
});

test("the two clusters of the pair hold the same databases and apps", () => {
  const [g, v] = ["bat-g.yaml", "bat-v.yaml"].map((f) => parseSpec(read(f)));
  assert.deepEqual(g!.pair!.databases, v!.pair!.databases);
  assert.deepEqual(g!.apps, v!.apps);
  assert.deepEqual(g!.platform!.postgres, v!.platform!.postgres);
  assert.deepEqual(g!.platform!.mysql, v!.platform!.mysql);
});
