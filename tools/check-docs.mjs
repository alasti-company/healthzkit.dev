import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const docs = join(root, "apps/docs");
const recipe = await readFile(join(docs, "guide/integrate-healthzkit.mdx"), "utf8");
const examples = [...recipe.matchAll(/^```ts health\.ts\n([\s\S]*?)^```/gm)];
assert.equal(examples.length, 1, "Expected one canonical health.ts example");

// Check the recipe's local page links and all navigation pages without fetching a site.
for (const [, path] of recipe.matchAll(/\]\(\/([^\s)#]+)(?:#[^)]*)?\)/g)) {
  await access(join(docs, `${path}.mdx`));
}
const config = JSON.parse(await readFile(join(docs, "docs.json"), "utf8"));
async function checkPages(groups) {
  for (const group of groups) {
    if (typeof group === "string") await access(join(docs, `${group}.mdx`));
    else await checkPages(group.pages ?? []);
  }
}
await checkPages(config.navigation.groups);

// Keep module resolution in the existing Node consumer, using its locked dependencies.
const temporary = await mkdtemp(join(root, "apps/example-node/.docs-check-"));
const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: "inherit" });
try {
  await writeFile(
    join(temporary, "health.ts"),
    examples[0][1] +
      `
import assert from "node:assert/strict";

async function verify(fail: boolean) {
  let queries = 0;
  let releases = 0;
  let closes = 0;
  const pool = {
    totalCount: 0, idleCount: 0, waitingCount: 0,
    connect: async () => ({
      query: async () => {
        queries++;
        if (fail) throw new Error("password=secret internal-host");
        return { rows: [] };
      },
      release: () => { releases++; },
    }),
    end: async () => { closes++; },
  };
  const { app, kit } = createProbes(pool as unknown as Pool);
  try {
    const ready = await app.request("/healthz/ready");
    assert.equal(ready.status, fail ? 503 : 200);
    const body = await ready.text();
    assert.doesNotMatch(body, /secret|internal-host|metadata|error/);
    assert.equal(queries, 1, "Readiness must query the supplied pool");
    assert.equal(releases, 1, "Borrowed connections must be released");
    assert.equal((await app.request("/healthz/live")).status, 200);
    assert.equal((await app.request("/healthz/startup")).status, 200);
    const head = await app.request("/healthz/ready", { method: "HEAD" });
    assert.equal(head.status, fail ? 503 : 200);
    assert.equal(await head.text(), "");
    const post = await app.request("/healthz/ready", { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD");
    kit.start();
    kit.beginDrain();
    assert.equal((await app.request("/healthz/ready")).status, 503);
    assert.equal((await app.request("/healthz/live")).status, 200);
  } finally {
    await kit.close();
  }
  assert.equal(closes, 0, "The shared pool remains application-owned");
  await pool.end();
  assert.equal(closes, 1);
}
await verify(false);
await verify(true);
console.log("Integration recipe: types, probes, failures, redaction, and ownership passed");
`,
  );
  await writeFile(
    join(temporary, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["node"],
      },
      files: ["health.ts"],
    }),
  );
  run(process.execPath, [
    join(root, "packages/healthzkit/node_modules/typescript/bin/tsc"),
    "--project",
    join(temporary, "tsconfig.json"),
  ]);
  run("vpx", [join(temporary, "health.ts")]);
} finally {
  await rm(temporary, { recursive: true, force: true });
}

for (const name of await readdir(join(root, "packages"))) {
  const manifest = JSON.parse(await readFile(join(root, "packages", name, "package.json"), "utf8"));
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const dependency of Object.keys(manifest[field] ?? {})) {
      const banned =
        dependency === "prom-client" ||
        dependency.startsWith("@opentelemetry/") ||
        dependency.startsWith("@prometheus-io/");
      assert.equal(banned, false, `${name} ${field} must not depend on ${dependency}`);
    }
  }
}

const observability = await readFile(join(docs, "guide/observability.mdx"), "utf8");
for (const [, path] of observability.matchAll(/\]\(\/([^\s)#]+)(?:#[^)]*)?\)/g)) {
  await access(join(docs, `${path}.mdx`));
}
for (const [label, sourcePath] of [
  ["telemetry.ts", join(root, "apps/example-telemetry/src/telemetry.ts")],
  ["index.ts", join(root, "apps/example-telemetry/src/index.ts")],
]) {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fences = [
    ...observability.matchAll(new RegExp(`^\`\`\`ts ${escapedLabel}\\n([\\s\\S]*?)^\`\`\``, "gm")),
  ];
  assert.equal(fences.length, 1, `Expected one ${label} example`);
  assert.equal(
    fences[0][1],
    await readFile(sourcePath, "utf8"),
    `${label} drifted from the example`,
  );
}
run("vp", ["run", "--filter", "@healthzkit/example-telemetry", "test"]);

const frameworks = await readFile(join(docs, "guide/frameworks.mdx"), "utf8");
function indentedFences(label) {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    ...frameworks.matchAll(
      new RegExp(`^( *)\`\`\`ts ${escapedLabel}\\n([\\s\\S]*?)^\\1\`\`\``, "gm"),
    ),
  ].map(([, indent, body]) =>
    body
      .split("\n")
      .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
      .join("\n"),
  );
}
for (const label of ["healthz-plugin.ts", "healthz-mount.ts"]) {
  const fences = indentedFences(label);
  assert.equal(fences.length, 1, `Expected one ${label} example`);
  assert.equal(
    fences[0],
    await readFile(join(root, "apps/example-frameworks/src", label), "utf8"),
    `${label} drifted from the example`,
  );
}
run("vp", ["run", "--filter", "@healthzkit/example-frameworks", "test"]);

// Run the Next.js route module with a real pg Pool. Nothing listens on port 1, so readiness fails.
const nextKit = indentedFences("app/healthz/kit.ts");
const nextRoute = indentedFences("app/healthz/[route]/route.ts");
assert.equal(nextKit.length, 1, "Expected one Next.js kit example");
assert.equal(nextRoute.length, 1, "Expected one Next.js route example");
assert.doesNotMatch(nextKit[0], /schedule|kit\.start\(/, "Serverless Next.js checks run on demand");
const next = await mkdtemp(join(root, "apps/example-frameworks/.docs-check-"));
try {
  await mkdir(join(next, "app/healthz/[route]"), { recursive: true });
  await writeFile(join(next, "app/healthz/kit.ts"), nextKit[0]);
  await writeFile(join(next, "app/healthz/[route]/route.ts"), nextRoute[0]);
  await writeFile(
    join(next, "verify.ts"),
    `import assert from "node:assert/strict";
import * as route from "./app/healthz/[route]/route";

const call = (method: string, path: string) => {
  const handler = route[method as keyof typeof route];
  return handler(new Request(\`http://localhost\${path}\`, { method }));
};
for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
  assert.equal(typeof route[method as keyof typeof route], "function", method);
}
for (const path of ["/healthz/live", "/healthz/startup"]) {
  const response = await call("GET", path);
  assert.equal(response.status, 200, path);
  assert.equal(response.headers.get("cache-control"), "no-store");
}
const ready = await call("GET", "/healthz/ready");
assert.equal(ready.status, 503);
const body = await ready.text();
assert.match(body, /"database":\\{"status":"fail"/);
assert.doesNotMatch(body, /secret|ECONNREFUSED|127\\.0\\.0\\.1|error|metadata/);
const head = await call("HEAD", "/healthz/ready");
assert.equal(head.status, 503);
assert.equal(await head.text(), "");
for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
  const response = await call(method, "/healthz/ready");
  assert.equal(response.status, 405, method);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
}
assert.equal((await call("GET", "/healthz/nope")).status, 404);
console.log("Next.js recipe: route exports, on-demand probes, redaction, HEAD, and 405 passed");
`,
  );
  await writeFile(
    join(next, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["node"],
      },
      files: ["verify.ts"],
    }),
  );
  run(process.execPath, [
    join(root, "packages/healthzkit/node_modules/typescript/bin/tsc"),
    "--project",
    join(next, "tsconfig.json"),
  ]);
  execFileSync("vpx", [join(next, "verify.ts")], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: "postgres://healthzkit:secret@127.0.0.1:1/app" },
  });
} finally {
  await rm(next, { recursive: true, force: true });
}
