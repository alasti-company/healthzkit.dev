import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { HealthKitCloseTimeoutError } from "healthzkit";
import { createShutdown } from "../src/shutdown.ts";
import { createFastifyApplication } from "../src/fastify-app.ts";
import { mockPool, serve, type Framework } from "./support.ts";

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(open.splice(0).map((close) => close()));
});

async function start(framework: Framework, fail = false) {
  const mocks = mockPool(fail);
  const served = await serve(framework, mocks.pool);
  let closed = false;
  const closeServer = async () => {
    if (closed) return;
    closed = true;
    await served.closeServer();
  };
  open.push(async () => {
    await closeServer();
    await served.kit.close();
  });
  return { ...mocks, ...served, closeServer };
}

describe.each(["fastify", "express"] as const)("%s drop-in", (framework) => {
  it("serves every probe with the kit's status, headers, and filtered body", async () => {
    const { url, query, release, end } = await start(framework);
    const ready = await fetch(`${url}/healthz/ready`);
    expect(ready.status).toBe(200);
    expect(ready.headers.get("cache-control")).toBe("no-store");
    expect(ready.headers.get("content-type")).toMatch(/^application\/json/);
    const body = await ready.text();
    expect(JSON.parse(body)).toMatchObject({
      status: "ok",
      checks: { database: { status: "ok" } },
    });
    expect(body).not.toMatch(/latencyMs|metadata|error/);
    expect(query).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect((await fetch(`${url}/healthz/live`)).status).toBe(200);
    expect((await fetch(`${url}/healthz/startup`)).status).toBe(200);
    expect((await fetch(`${url}/healthz/ready?probe=kubelet`)).status).toBe(200);
    expect((await fetch(`${url}/healthz/nope`)).status).toBe(404);
    expect(end).not.toHaveBeenCalled();
  });

  it("answers HEAD without a body, rejects other methods with Allow, and ignores conditional requests", async () => {
    const { url } = await start(framework);
    const head = await fetch(`${url}/healthz/ready`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("cache-control")).toBe("no-store");
    expect(await head.text()).toBe("");
    for (const method of ["POST", "DELETE", "OPTIONS"]) {
      const response = await fetch(`${url}/healthz/live`, { method });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow"), method).toBe("GET, HEAD");
    }
    const conditional = await fetch(`${url}/healthz/ready`, { headers: { "if-none-match": "*" } });
    expect(conditional.status).toBe(200);
    expect(conditional.headers.get("etag")).toBeNull();
  });

  it("fails readiness without failing liveness or exposing driver errors", async () => {
    const { url } = await start(framework, true);
    const ready = await fetch(`${url}/healthz/ready`);
    expect(ready.status).toBe(503);
    expect(await ready.text()).not.toMatch(/secret|internal-host|password/);
    expect((await fetch(`${url}/healthz/live`)).status).toBe(200);
    const home = await fetch(`${url}/`);
    expect(home.status).toBe(503);
    expect(await home.text()).not.toContain("secret");
  });

  it("drains on shutdown, then closes HTTP, the kit, and the app-owned pool in order", async () => {
    const { url, kit, beginDrain, closeServer, end } = await start(framework);
    kit.start();
    expect((await fetch(`${url}/healthz/ready`)).status).toBe(200);
    expect((await fetch(`${url}/`)).status).toBe(200);
    const events: string[] = [];
    const forceExit = vi.fn();
    const shutdown = createShutdown({
      beginDrain: () => {
        events.push("drain");
        beginDrain();
      },
      closeServer: async () => {
        await closeServer();
        events.push("server");
      },
      closeKit: async () => {
        await kit.close();
        events.push("kit");
      },
      closePool: async () => {
        expect(events).toContain("kit");
        events.push("pool");
        await end();
      },
      forceExit,
      drainMs: 300,
      deadlineMs: 5_000,
    });
    const done = shutdown();
    expect(shutdown()).toBe(done);
    expect(events).toEqual(["drain"]);
    const ready = await fetch(`${url}/healthz/ready`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({ status: "fail", checks: {} });
    expect((await fetch(`${url}/healthz/live`)).status).toBe(200);
    expect((await fetch(`${url}/`)).status).toBe(503);
    expect(end).not.toHaveBeenCalled();
    await done;
    expect(events).toEqual(["drain", "server", "kit", "pool"]);
    expect(end).toHaveBeenCalledOnce();
    await expect(fetch(`${url}/healthz/live`)).rejects.toThrow();
    expect(forceExit).not.toHaveBeenCalled();
  });
});

describe("fastify plugin options", () => {
  it("moves the public URL with a Fastify prefix and rejects a basePath the kit does not serve", async () => {
    const Fastify = (await import("fastify")).default;
    const { healthz } = await import("../src/healthz-plugin.ts");
    const { createKit } = await import("../src/kit.ts");
    const kit = createKit(mockPool().pool);
    const app = Fastify();
    void app.register(healthz, { kit, prefix: "/internal" });
    expect((await app.inject("/internal/healthz/ready")).statusCode).toBe(200);
    expect((await app.inject("/healthz/ready")).statusCode).toBe(404);
    await app.close();
    const mismatch = Fastify();
    void mismatch.register(healthz, { kit, basePath: "/health" });
    await expect(mismatch.ready()).rejects.toThrow("/health/live is not a route of this kit");
    await mismatch.close();
    await kit.close();
  });
});

describe("shutdown deadline", () => {
  it("rejects on the kit close deadline and leaves the pool open when a check hangs", async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { pool, query, end } = mockPool();
    query.mockImplementation(() => new Promise(() => {}));
    const application = createFastifyApplication(pool);
    application.kit.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledOnce();
    const forceExit = vi.fn();
    const shutdown = createShutdown({
      beginDrain: application.beginDrain,
      closeServer: async () => {},
      closeKit: () => application.kit.close(),
      closePool: () => pool.end(),
      forceExit,
      drainMs: 5_000,
      deadlineMs: 25_000,
    });
    const result = shutdown().then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(9_999);
    expect(errors).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const error = await result;
    expect(error).toBeInstanceOf(HealthKitCloseTimeoutError);
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      "Health checks exceeded the 5000ms close deadline",
    );
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(forceExit).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
