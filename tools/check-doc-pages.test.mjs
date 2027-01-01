import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "vite-plus/test";
import { checkDocPages } from "./check-doc-pages.mjs";

const description = "a".repeat(70);
let docs;
beforeEach(async () => {
  docs = await mkdtemp(join(tmpdir(), "healthzkit-doc-pages-"));
  await mkdir(join(docs, "guide"));
});
afterEach(() => rm(docs, { recursive: true, force: true }));

function writePage(file, body, desc = description) {
  return writeFile(join(docs, file), `---\ntitle: Page\ndescription: "${desc}"\n---\n${body}\n`);
}

test("checks descriptions throughout the docs, without counting quotation marks", async () => {
  await writePage("index.mdx", "", "a".repeat(160));
  await writePage("guide/other.mdx", "", "a".repeat(69));
  await assert.rejects(checkDocPages(docs), /guide\/other\.mdx: description has 69 characters/);
  await writePage("guide/other.mdx", "", "a".repeat(165));
  await assert.rejects(checkDocPages(docs), /guide\/other\.mdx: description has 165 characters/);
  await writePage("guide/other.mdx", "");
  await checkDocPages(docs);
});

test("checks root-relative Markdown and MDX links and page-local anchors", async () => {
  await writePage("index.mdx", '## Real heading\n<Card href="/guide/other" />');
  await writePage(
    "guide/other.mdx",
    "## Next.js and `code`\n[back](/#real-heading)\n[local](#nextjs-and-code)",
  );
  await checkDocPages(docs);
  await writePage("guide/other.mdx", "## New heading\n[local](#nextjs-and-code)");
  await assert.rejects(checkDocPages(docs), /guide\/other\.mdx: broken anchor #nextjs-and-code/);
  await writePage("guide/other.mdx", "[missing](/guide/missing)");
  await assert.rejects(checkDocPages(docs), /guide\/other\.mdx: broken link \/guide\/missing/);
  await writePage("guide/other.mdx", "");
  await writePage("index.mdx", '<Card href="/guide/missing" />');
  await assert.rejects(checkDocPages(docs), /index\.mdx: broken link \/guide\/missing/);
});

test("rejects headings removed or moved into a fenced code block", async () => {
  await writePage("index.mdx", "[reference](/guide/other#target)");
  await writePage(
    "guide/other.mdx",
    "## Target\n\n  ```md\n  [example](/guide/not-a-real-page)\n  ```",
  );
  await checkDocPages(docs);
  await writePage("guide/other.mdx", "````md\n## Target\n```\n````");
  await assert.rejects(checkDocPages(docs), /index\.mdx: broken anchor \/guide\/other#target/);
});
