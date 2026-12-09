import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

/** The levels of the headings of a Markdown file, outside code blocks: "##", "###"... */
function headings(file: string): string[] {
  let fence = false;
  const out: string[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : /^(#{1,6})\s/.exec(line);
    if (m) out.push(m[1]!);
  }
  return out;
}

const docs = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".md")).sort();

test("every doc has its Spanish translation in docs/es, and only those", () => {
  assert.deepEqual(docs("docs/es"), docs("docs"));
});

test("the Spanish translation of each doc has the same headings, in the same order", () => {
  // A section added to the English doc and not to its translation shows up here.
  for (const f of docs("docs")) assert.deepEqual(headings(`docs/es/${f}`), headings(`docs/${f}`), `docs/es/${f} does not follow docs/${f}: translate what changed`);
});

test("README.es.md, the Spanish home page of the site, has the same headings as README.md", () => {
  assert.deepEqual(headings("README.es.md"), headings("README.md"), "README.es.md does not follow README.md: translate what changed");
});

test("every doc has a place in the sidebar of the documentation site", () => {
  const config = readFileSync("site/astro.config.mjs", "utf8");
  for (const f of docs("docs")) assert.ok(config.includes(`"${f.slice(0, -3)}"`), `add ${f.slice(0, -3)} to the sidebar in site/astro.config.mjs`);
});
