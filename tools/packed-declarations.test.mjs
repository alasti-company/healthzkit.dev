import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, test } from "vite-plus/test";
import {
  formatMissingPackedFiles,
  missingPackedFiles,
  publicEntryFiles,
} from "./packed-declarations.mjs";

const temporary = await mkdtemp(join(tmpdir(), "healthzkit-packed-declarations-"));
afterAll(() => rm(temporary, { recursive: true, force: true }));

const manifest = async (name) =>
  JSON.parse(await readFile(new URL(`../packages/${name}/package.json`, import.meta.url), "utf8"));

// Packs a stand-in package with the real manifest and every public file except `omit`.
async function pack(pkg, omit) {
  const directory = await mkdtemp(join(temporary, "package-"));
  const { name, version, type, files, exports } = pkg;
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ name, version, type, files, exports }),
  );
  for (const { file } of publicEntryFiles(pkg)) {
    if (file === omit) continue;
    await mkdir(dirname(join(directory, file)), { recursive: true });
    await writeFile(join(directory, file), "export {};\n");
  }
  const destination = await mkdtemp(join(temporary, "tarball-"));
  const [{ filename }] = JSON.parse(
    execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", destination], {
      cwd: directory,
      encoding: "utf8",
    }),
  );
  return join(destination, filename);
}

test("derives every public entry and declaration from the manifest exports", async () => {
  assert.deepEqual(publicEntryFiles(await manifest("rabbitmq")), [
    { subpath: ".", file: "dist/index.mjs" },
    { subpath: ".", file: "dist/index.d.mts" },
    { subpath: "./amqp-connection-manager", file: "dist/amqp-connection-manager.mjs" },
    { subpath: "./amqp-connection-manager", file: "dist/amqp-connection-manager.d.mts" },
    { subpath: "./amqplib", file: "dist/amqplib.mjs" },
    { subpath: "./amqplib", file: "dist/amqplib.d.mts" },
  ]);
  assert.deepEqual(
    publicEntryFiles({
      name: "conditional",
      exports: { ".": { types: "./types/index.d.ts", default: "./lib/index.js" } },
    }),
    [{ subpath: ".", file: "types/index.d.ts" }],
  );
});

test("fails closed on exports whose declaration cannot be derived", () => {
  assert.throws(
    () => publicEntryFiles({ name: "wildcard", exports: { "./*": "./dist/*.mjs" } }),
    /wildcard: cannot derive the declaration file for export "\.\/\*"/,
  );
  assert.throws(
    () => publicEntryFiles({ name: "untyped", exports: { ".": { import: "./dist/index.mjs" } } }),
    /untyped: cannot derive/,
  );
});

test("accepts a complete pack", async () => {
  const pkg = await manifest("rabbitmq");
  assert.deepEqual(await missingPackedFiles(pkg, await pack(pkg)), []);
});

for (const [name, subpath, file] of [
  ["rabbitmq", "./amqp-connection-manager", "dist/amqp-connection-manager.d.mts"],
  ["redis", "./upstash", "dist/upstash.d.mts"],
]) {
  test(`names the package and file when ${file} is missing from @healthzkit/${name}`, async () => {
    const pkg = await manifest(name);
    const tarball = await pack(pkg, file);
    const missing = await missingPackedFiles(pkg, tarball);
    assert.deepEqual(missing, [{ subpath, file }]);
    assert.match(
      formatMissingPackedFiles([{ pkg, tarball, missing }]),
      new RegExp(
        `@healthzkit/${name}@${pkg.version} \\(.+\\.tgz\\): ${file} for export "${subpath}"`,
      ),
    );
  });
}
