// Copies the docs into the Starlight content folder: ../../docs/*.md as English,
// ../../docs/es/*.md as Spanish, and ../../README.md and ../../README.es.md as
// the home pages of each language. Takes the
// title from the first "# " heading and turns links into site URLs; links to
// anything that is not a doc (source files, examples) go to GitHub.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const OUT = path.resolve(import.meta.dir, "../src/content/docs");
const BASE = "/stardust/";
const GITHUB = "https://github.com/argenisleon/stardust/blob/master/";

/** The site URL of a repository file, or undefined when it is not a page of the site. */
function pageUrl(file: string): string | undefined {
  if (file === "README.md") return BASE;
  if (file === "README.es.md") return `${BASE}es/`;
  const m = /^docs\/(es\/)?([a-z0-9-]+)\.md$/.exec(file);
  return m ? `${BASE}${m[1] ?? ""}${m[2]}/` : undefined;
}

function rewriteLinks(body: string, source: string): string {
  return body.replace(/\]\(([^)\s]+)\)/g, (whole, target: string) => {
    if (/^([a-z]+:|#)/.test(target)) return whole;
    const [file, anchor] = target.split("#") as [string, string | undefined];
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(source), file)).replace(/\/$/, "");
    const url = pageUrl(resolved) ?? GITHUB + resolved;
    return `](${url}${anchor ? `#${anchor}` : ""})`;
  });
}

function convert(source: string, target: string) {
  const text = readFileSync(path.join(ROOT, source), "utf8").replace(/\r\n/g, "\n");
  const h1 = /^# (.+)\n+/m.exec(text);
  if (!h1) throw new Error(`${source} has no "# " title`);
  const title = h1[1]!.replace(/`/g, "");
  const body = rewriteLinks(text.slice(0, h1.index) + text.slice(h1.index + h1[0].length), source);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `---\ntitle: ${JSON.stringify(title)}\neditUrl: ${GITHUB.replace("/blob/", "/edit/")}${source}\n---\n\n${body}`);
}

rmSync(OUT, { recursive: true, force: true });
convert("README.md", path.join(OUT, "index.md"));
convert("README.es.md", path.join(OUT, "es", "index.md"));
for (const [dir, out] of [["docs", OUT], ["docs/es", path.join(OUT, "es")]] as const) {
  for (const f of readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".md"))) convert(`${dir}/${f}`, path.join(out, f));
}
console.log("docs synced into", path.relative(process.cwd(), OUT));
