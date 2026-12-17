import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, "close");
  return port;
}

async function poll(url: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return await fetch(url);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`${url} never answered`);
}

describe.each(["fastify", "express"] as const)("%s process", (framework) => {
  it("drains on SIGTERM, keeps liveness up, and exits cleanly", { timeout: 20_000 }, async () => {
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL(`../src/${framework}.ts`, import.meta.url))],
      {
        // Nothing listens on port 1, so readiness reports the database as failed.
        env: {
          ...process.env,
          PORT: String(port),
          DATABASE_URL: "postgres://user:secret@127.0.0.1:1/app",
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const exit = once(child, "exit");
    try {
      const url = `http://127.0.0.1:${port}`;
      const before = await poll(`${url}/healthz/ready`);
      expect(before.status).toBe(503);
      expect(await before.json()).toMatchObject({ checks: { database: { status: "fail" } } });
      child.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 200));
      const draining = await fetch(`${url}/healthz/ready`);
      expect(draining.status).toBe(503);
      expect(await draining.json()).toEqual(
        expect.objectContaining({ status: "fail", checks: {} }),
      );
      expect((await fetch(`${url}/healthz/live`)).status).toBe(200);
      const [code, signal] = await exit;
      expect({ code, signal, stderr }).toMatchObject({ code: 0, signal: null });
      expect(stderr).not.toMatch(/secret/);
      await expect(fetch(`${url}/healthz/live`)).rejects.toThrow();
    } finally {
      child.kill("SIGKILL");
    }
  });
});
