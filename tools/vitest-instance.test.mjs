import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vite-plus/test";

const root = fileURLToPath(new URL("..", import.meta.url));

function workspaceDirectories() {
  const directories = [root];
  for (const group of ["apps", "packages", "tools"]) {
    for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
      const directory = join(root, group, entry.name);
      if (entry.isDirectory() && existsSync(join(directory, "package.json"))) {
        directories.push(directory);
      }
    }
  }
  return directories;
}

function usesVitePlus(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  return Boolean(manifest.dependencies?.["vite-plus"] ?? manifest.devDependencies?.["vite-plus"]);
}

// Vitest's persistent module cache in node_modules/.vitest-cache keys entries by file,
// content, version and config, not by the Vitest copy that wrote them. Cached code
// imports that copy by absolute path, so a run under another copy of the same version
// loads an uninitialised runner and fails with "reading 'config'" (HEALTH-37). The
// integration runner starts from the root and direct runs start from a package, so
// both must resolve the same Vitest.
test("every workspace runs the same Vitest copy as the root", () => {
  const copies = new Map();
  for (const directory of workspaceDirectories().filter(usesVitePlus)) {
    const vitePlus = realpathSync(join(directory, "node_modules", "vite-plus"));
    const vitest = realpathSync(join(dirname(vitePlus), "vitest"));
    const name = relative(root, directory) || ".";
    copies.set(vitest, [...(copies.get(vitest) ?? []), name]);
  }
  assert.equal(
    copies.size,
    1,
    `Workspaces resolve different Vitest copies; align the peers that split vite-plus:\n${[
      ...copies,
    ]
      .map(([path, names]) => `${relative(root, path)}: ${names.join(", ")}`)
      .join("\n")}`,
  );
});
