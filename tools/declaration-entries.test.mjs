import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite-plus/pack";
import { afterAll, test } from "vite-plus/test";

const temporary = await mkdtemp(join(tmpdir(), "healthzkit-declaration-entries-"));
afterAll(() => rm(temporary, { recursive: true, force: true }));

// Rolldown can load an entry through another entry's import before it marks it as
// an entry. Hold that entry's resolution until the import has transformed it, which
// forces the order that dropped its declaration on CI (HEALTH-32).
function holdEntryUntilImported(entryFile) {
  let imported;
  const transformed = new Promise((resolve) => (imported = resolve));
  const hold = { released: undefined };
  return {
    hold,
    plugin: {
      name: "hold-entry-until-imported",
      resolveId: {
        order: "pre",
        async handler(id, importer, options) {
          if (importer || !options?.isEntry || !id.endsWith(entryFile)) return null;
          hold.released = await Promise.race([
            transformed.then(() => "import"),
            new Promise((resolve) => setTimeout(resolve, 100, "timeout")),
          ]);
          return null;
        },
      },
      transform: {
        order: "pre",
        handler(_code, id) {
          if (id.endsWith(entryFile)) imported();
        },
      },
    },
  };
}

for (const [name, entryFile] of [
  ["redis", "src/upstash.ts"],
  ["paas", "src/fly.ts"],
  ["rabbitmq", "src/amqp-connection-manager.ts"],
]) {
  test(`emits ${entryFile.slice(4, -3)}.d.mts when @healthzkit/${name} imports that entry first`, async () => {
    const cwd = fileURLToPath(new URL(`../packages/${name}/`, import.meta.url));
    const { default: config } = await import(`../packages/${name}/vite.config.ts`);
    const outDir = await mkdtemp(join(temporary, `${name}-`));
    const { hold, plugin } = holdEntryUntilImported(entryFile);
    await build({
      ...config.pack,
      cwd,
      config: false,
      outDir,
      exports: false,
      logLevel: "silent",
      plugins: [plugin],
    });
    assert.ok(hold.released, `the ${entryFile} entry resolution was never held`);
    const emitted = new Set(await readdir(outDir));
    const missing = config.pack.entry
      .map((entry) => entry.replace(/^(\.\/)?src\//, "").replace(/\.ts$/, ".d.mts"))
      .filter((file) => !emitted.has(file));
    assert.deepEqual(
      missing,
      [],
      `held until ${hold.released}; emitted ${[...emitted].join(", ")}`,
    );
  });
}
