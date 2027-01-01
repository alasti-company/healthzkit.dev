import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { parsePublishedPackages, verifyPublications } from "./verify-publication.mjs";

const packageA = { name: "@healthzkit/a", version: "1.2.3" };
const packageB = { name: "healthzkit", version: "2.0.0" };
const tarball = (pkg) => `https://registry.npmjs.org/${pkg.name}/-/package-${pkg.version}.tgz`;
const metadata = (pkg, latest = pkg.version) =>
  Response.json({
    "dist-tags": { latest },
    versions: { [pkg.version]: { dist: { tarball: tarball(pkg) } } },
  });

function fixture(request) {
  let time = 0;
  const logs = [];
  const waits = [];
  return {
    logs,
    waits,
    options: {
      request,
      now: () => time,
      wait: async (ms) => {
        waits.push(ms);
        time += ms;
      },
      log: (message) => logs.push(message),
    },
  };
}

test("polls until the exact version and latest tag are available; doesn't recheck completed packages", async () => {
  let attempts = 0;
  let bRequests = 0;
  const { options, logs, waits } = fixture(async (url) => {
    if (url.href === tarball(packageA))
      return new Response(null, { status: attempts === 1 ? 404 : 200 });
    if (url.href === tarball(packageB)) return new Response(null, { status: 200 });
    if (decodeURIComponent(url.pathname) === "/@healthzkit/a") {
      attempts++;
      return metadata(packageA, attempts === 2 ? "1.2.2" : packageA.version);
    }
    bRequests++;
    return metadata(packageB);
  });
  await verifyPublications([packageA, packageB], options);
  assert.deepEqual(waits, [30000, 30000]);
  assert.equal(bRequests, 1);
  assert.ok(logs.some((line) => line.includes("latest=1.2.3; tarball HTTP 404")));
  assert.ok(logs.some((line) => line.includes("latest=1.2.2; tarball HTTP 200")));
  assert.ok(
    logs.some((line) =>
      line.includes("@healthzkit/a@1.2.3: npm latest=1.2.3; tarball HTTP 200 (verified)"),
    ),
  );
});

test("retries missing version metadata and transient request errors", async () => {
  let attempts = 0;
  const { options, logs } = fixture(async (url) => {
    if (url.href === tarball(packageA)) return new Response(null, { status: 200 });
    attempts++;
    if (attempts === 1) throw new Error("temporarily offline");
    if (attempts === 2) return new Response(null, { status: 503 });
    if (attempts === 3) return Response.json({ "dist-tags": { latest: "1.2.2" } });
    return metadata(packageA);
  });
  await verifyPublications([packageA], options);
  assert.equal(attempts, 4);
  assert.ok(logs.some((line) => line.includes("temporarily offline")));
  assert.ok(logs.some((line) => line.includes("HTTP 503")));
  assert.ok(logs.some((line) => line.includes("version tarball metadata absent")));
});

test("deadline rejects only the still-missing package versions", async () => {
  const { options, waits } = fixture(async (url) => {
    if (url.href === tarball(packageB)) return new Response(null, { status: 200 });
    if (decodeURIComponent(url.pathname) === "/healthzkit") return metadata(packageB);
    return new Response(null, { status: 404 });
  });
  await assert.rejects(verifyPublications([packageA, packageB], options), {
    message: "Publication not verified before deadline: @healthzkit/a@1.2.3",
  });
  assert.equal(waits.length, 40);
  assert.equal(
    waits.reduce((total, ms) => total + ms, 0),
    20 * 60_000,
  );
});

test("fails closed on empty or malformed changesets output", () => {
  for (const input of [undefined, "", "[]", "{}", '[{"name":"a"}]']) {
    assert.throws(() => parsePublishedPackages(input));
  }
  assert.deepEqual(parsePublishedPackages(JSON.stringify([packageA])), [packageA]);
});

test("CLI fails instead of accepting an empty changesets result", () => {
  const result = spawnSync(process.execPath, ["tools/verify-publication.mjs"], {
    env: { ...process.env, PUBLISHED_PACKAGES: "[]" },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /without a valid published-packages list/);
});

test("the CLI used by the release workflow succeeds against a mocked registry", () => {
  const mock = `globalThis.fetch = async (url) => {
    if (url.href === "${tarball(packageA)}") return new Response(null, { status: 200 });
    if (decodeURIComponent(url.pathname) !== "/@healthzkit/a") throw Error("unexpected registry URL");
    return Response.json({
      "dist-tags": { latest: "${packageA.version}" },
      versions: { "${packageA.version}": { dist: { tarball: "${tarball(packageA)}" } } },
    });
  };`;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(mock),
      "tools/verify-publication.mjs",
    ],
    { env: { ...process.env, PUBLISHED_PACKAGES: JSON.stringify([packageA]) }, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /@healthzkit\/a@1\.2\.3: npm latest=1\.2\.3; tarball HTTP 200 \(verified\)/,
  );
});

test("the release CLI exits nonzero and names the missing version at the deadline", () => {
  const mock = `let time = 0;
    Date.now = () => time;
    globalThis.fetch = async () => {
      time += 20 * 60_000;
      return new Response(null, { status: 404 });
    };`;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(mock),
      "tools/verify-publication.mjs",
    ],
    { env: { ...process.env, PUBLISHED_PACKAGES: JSON.stringify([packageA]) }, encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stdout, /@healthzkit\/a@1\.2\.3: npm metadata HTTP 404/);
  assert.match(result.stderr, /Publication not verified before deadline: @healthzkit\/a@1\.2\.3/);
});
