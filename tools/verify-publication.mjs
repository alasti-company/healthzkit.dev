import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const registry = "https://registry.npmjs.org/";
const intervalMs = 30_000;
const deadlineMs = 20 * 60_000;
const requestTimeoutMs = 10_000;

export function parsePublishedPackages(value) {
  const packages = JSON.parse(value);
  if (
    !Array.isArray(packages) ||
    packages.length === 0 ||
    packages.some(
      (pkg) =>
        typeof pkg?.name !== "string" ||
        !pkg.name ||
        typeof pkg.version !== "string" ||
        !pkg.version,
    )
  ) {
    throw new Error("Changesets reported publication without a valid published-packages list.");
  }
  return packages;
}

async function checkPackage(pkg, request, remaining) {
  const fetchOptions = () => {
    const timeLeft = remaining();
    if (timeLeft <= 0) throw new Error("Verification deadline reached");
    return {
      cache: "no-store",
      signal: AbortSignal.timeout(Math.min(requestTimeoutMs, timeLeft)),
      redirect: "error",
    };
  };
  const metadata = await request(new URL(encodeURIComponent(pkg.name), registry), fetchOptions());
  if (metadata.status !== 200) {
    await metadata.body?.cancel();
    return { ready: false, message: `npm metadata HTTP ${metadata.status}` };
  }
  const data = await metadata.json();
  const latest = data["dist-tags"]?.latest;
  const url = data.versions?.[pkg.version]?.dist?.tarball;
  if (typeof url !== "string") {
    return {
      ready: false,
      message: `npm latest=${latest ?? "(missing)"}; version tarball metadata absent`,
    };
  }
  const tarball = new URL(url);
  if (tarball.origin !== new URL(registry).origin) {
    return { ready: false, message: "npm tarball metadata does not point to the public registry" };
  }
  const response = await request(tarball, fetchOptions());
  // Only the HTTP status is needed. Don't download every package's contents.
  await response.body?.cancel();
  return {
    ready: latest === pkg.version && response.status === 200,
    message: `npm latest=${latest ?? "(missing)"}; tarball HTTP ${response.status}`,
  };
}

export async function verifyPublications(
  packages,
  { request = fetch, wait = sleep, now = Date.now, log = console.log } = {},
) {
  const expires = now() + deadlineMs;
  const remaining = () => Math.max(0, expires - now());
  const pending = new Map(packages.map((pkg) => [`${pkg.name}@${pkg.version}`, pkg]));
  while (pending.size && remaining() > 0) {
    await Promise.all(
      [...pending].map(async ([id, pkg]) => {
        try {
          const { ready, message } = await checkPackage(pkg, request, remaining);
          log(`${id}: ${message}${ready ? " (verified)" : ""}`);
          if (ready && remaining() > 0) pending.delete(id);
        } catch (error) {
          log(`${id}: npm verification request failed: ${error.message}`);
        }
      }),
    );
    if (pending.size && remaining() > 0) {
      await wait(Math.min(intervalMs, remaining()));
    }
  }
  if (pending.size) {
    throw new Error(`Publication not verified before deadline: ${[...pending.keys()].join(", ")}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await verifyPublications(parsePublishedPackages(process.env.PUBLISHED_PACKAGES));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
