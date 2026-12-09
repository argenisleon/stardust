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

// llms.txt (https://llmstxt.org): an index of the English docs for agents that read the site without the MCP
// server, and llms-full.txt with all of them in one file, in the order of the sidebar.
const SITE = "https://argenisleon.github.io/stardust/";
const PUBLIC = path.resolve(import.meta.dir, "../public");
const config = readFileSync(path.resolve(import.meta.dir, "../astro.config.mjs"), "utf8");
const groups = [...config.matchAll(/group\("([^"]+)", "[^"]+", \[([^\]]*)\]\)/g)].map((m) => ({
  label: m[1]!,
  slugs: [...m[2]!.matchAll(/"([a-z0-9-]+)"/g)].map((s) => s[1]!),
}));

/** The title and the first paragraph of prose of a doc, without Markdown links. */
function summaryOf(text: string): { title: string; summary: string } {
  const title = /^# (.+)$/m.exec(text)![1]!.replace(/`/g, "");
  const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim());
  const prose = paragraphs.find((p) => /^[A-Za-z*`]/.test(p) && !p.startsWith("# ")) ?? "";
  const plain = prose.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*/g, "").replace(/\s+/g, " ");
  return { title, summary: plain.length > 220 ? `${plain.slice(0, 217).replace(/\s+\S*$/, "")}...` : plain };
}

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
const readme = summaryOf(read("README.md"));
const index = [
  "# stardust",
  "",
  `> ${readme.summary}`,
  "",
  "To use it from an agent, run its MCP server and the skills stardust-design and stardust-deploy (see the README); these docs explain what each part does, its limits and what was tested on real clouds.",
  "",
  ...groups.flatMap((g) => [
    `## ${g.label}`,
    "",
    ...g.slugs.map((slug) => {
      const { title, summary } = summaryOf(read(`docs/${slug}.md`));
      return `- [${title}](${SITE}${slug}/)${summary ? `: ${summary}` : ""}`;
    }),
    "",
  ]),
  "## Optional",
  "",
  `- [All the docs in one file](${SITE}llms-full.txt)`,
  `- [Source code](https://github.com/argenisleon/stardust)`,
  "",
].join("\n");
const full = ["README.md", ...groups.flatMap((g) => g.slugs.map((s) => `docs/${s}.md`))].map((f) => `<!-- ${f} -->\n\n${read(f).trim()}\n`).join("\n");
mkdirSync(PUBLIC, { recursive: true });
writeFileSync(path.join(PUBLIC, "llms.txt"), index);
writeFileSync(path.join(PUBLIC, "llms-full.txt"), full);
console.log("llms.txt and llms-full.txt written into", path.relative(process.cwd(), PUBLIC));
