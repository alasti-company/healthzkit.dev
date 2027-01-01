import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, posix } from "node:path";

async function* pageFiles(directory, prefix = "") {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = posix.join(prefix, entry.name);
    if (entry.isDirectory()) yield* pageFiles(join(directory, entry.name), relative);
    else if (entry.name.endsWith(".mdx")) yield relative;
  }
}

// Code fences can contain example links and headings that do not exist on the rendered page.
function pageBody(source) {
  const lines = source.split("\n");
  let fence;
  return lines
    .filter((line) => {
      const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim())
          fence = undefined;
        return false;
      }
      return !fence;
    })
    .join("\n");
}

function headingAnchors(body) {
  const anchors = new Set();
  for (const [, heading] of body.matchAll(/^[ ]{0,3}#{1,6}[ \t]+(.+)$/gm)) {
    const slug = heading
      .trim()
      .replace(/\s+#+\s*$/, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    let anchor = slug;
    let suffix = 1;
    while (anchors.has(anchor)) anchor = `${slug}-${suffix++}`;
    anchors.add(anchor);
  }
  return anchors;
}

export async function checkDocPages(docs) {
  const pages = new Map();
  for await (const file of pageFiles(docs)) {
    const source = await readFile(join(docs, file), "utf8");
    const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    const description = frontmatter?.[1]
      .match(/^description:[ \t]*([^\r\n]+)$/m)?.[1]
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2");
    assert.ok(description, `${file}: missing single-line description`);
    const length = [...description].length;
    assert.ok(
      length >= 70 && length <= 160,
      `${file}: description has ${length} characters (expected 70–160)`,
    );
    const body = pageBody(source.slice(frontmatter[0].length));
    pages.set(file.slice(0, -4), { file, body, anchors: headingAnchors(body) });
  }

  for (const [name, page] of pages) {
    // The docs use root-relative and fragment links, including MDX Card hrefs.
    for (const match of page.body.matchAll(
      /\]\(((?:\/|#)[^\s)]+)\)|\bhref=["']((?:\/|#)[^"']+)["']/g,
    )) {
      const link = match[1] ?? match[2];
      if (link.startsWith("//")) continue;
      const [path, anchor] = link.split("#");
      const target = path ? decodeURIComponent(path).replace(/^\/|\/$/g, "") || "index" : name;
      const destination = pages.get(target);
      assert.ok(destination, `${page.file}: broken link ${link}`);
      if (anchor) {
        assert.ok(
          destination.anchors.has(decodeURIComponent(anchor)),
          `${page.file}: broken anchor ${link}`,
        );
      }
    }
  }
}
