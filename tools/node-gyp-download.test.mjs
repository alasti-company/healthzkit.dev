import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { test } from "vite-plus/test";

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const nodeGyp = require.resolve("node-gyp/bin/node-gyp.js");
const tar = createRequire(nodeGyp)("tar");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

test.each(["valid", "wrong checksum", "corrupt archive"])(
  "node-gyp verifies a chunked archive: %s",
  async (scenario) => {
    const directory = await mkdtemp(join(tmpdir(), "healthzkit-node-gyp-"));
    const server = createServer();

    try {
      const archiveRoot = `node-${process.version}`;
      const archiveName = `${archiveRoot}-headers.tar.gz`;
      const headerPath = join("include", "node", "fixture.h");
      const source = join(directory, archiveRoot, headerPath);
      await mkdir(dirname(source), { recursive: true });
      await writeFile(source, "test header\n");
      const archivePath = join(directory, "fixture.tar");
      await tar.create({ file: archivePath, cwd: directory }, [archiveRoot]);

      const archive = gzipSync(await readFile(archivePath));
      if (scenario === "corrupt archive") archive[0] = 0;
      const actualHash = sha256(archive);
      const expectedHash = scenario === "valid" ? actualHash : "0".repeat(64);
      const nodeLib = Buffer.from("test node.lib");
      server.on("request", (request, response) => {
        if (request.url.endsWith(`/${archiveName}`)) {
          // Split the gzip trailer across reads after the complete tar payload.
          response.write(archive.subarray(0, -8));
          setTimeout(() => {
            response.write(archive.subarray(-8, -4));
            setTimeout(() => response.end(archive.subarray(-4)), 100);
          }, 100);
        } else if (request.url.endsWith("/SHASUMS256.txt")) {
          response.end(
            `${expectedHash}  ${archiveName}\n${sha256(nodeLib)}  win-${process.arch}/node.lib\n`,
          );
        } else if (request.url.endsWith("/node.lib")) {
          response.end(nodeLib);
        } else {
          response.writeHead(404).end();
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");

      const devDir = join(directory, "headers");
      const install = run(
        process.execPath,
        [
          nodeGyp,
          "install",
          "--dist-url",
          `http://127.0.0.1:${server.address().port}`,
          "--noproxy",
          "127.0.0.1",
          "--devdir",
          devDir,
        ],
        { timeout: 4000 },
      );
      const installed = join(devDir, process.versions.node);

      if (scenario === "valid") {
        await install;
        assert.equal(await readFile(join(installed, headerPath), "utf8"), "test header\n");
      } else {
        await assert.rejects(
          install,
          new RegExp(`local checksum ${actualHash} not match remote ${expectedHash}`),
        );
        await assert.rejects(access(join(installed, headerPath)), { code: "ENOENT" });
      }
      await assert.rejects(access(join(installed, "headers.tar.gz")), { code: "ENOENT" });
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
