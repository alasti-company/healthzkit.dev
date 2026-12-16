import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { HealthKitCloseTimeoutError } from "healthzkit";
import type { Pool } from "pg";
import { createApplication } from "../src/app.ts";
import { createShutdown } from "../src/shutdown.ts";

function mockPool(fail = false) {
  const query = vi.fn(async () => {
    if (fail) throw new Error("password=secret internal-host");
    return { rows: [] };
  });
  const release = vi.fn();
  const end = vi.fn();
  const pool = {
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
    connect: vi.fn(async () => ({ query, release })),
    query,
    end,
  };
  return { pool: pool as unknown as Pool, query, release, end };
}

afterEach(() => vi.useRealTimers());

describe("production probes", () => {
  it("shares the app pool, releases borrowed clients, and keeps ownership with the app", async () => {
    const { pool, query, release, end } = mockPool();
    const application = createApplication(pool);
    const ready = await application.app.request("/healthz/ready");
    expect(ready.status).toBe(200);
    expect(ready.headers.get("cache-control")).toBe("no-store");
    expect(await ready.text()).not.toMatch(/latencyMs/);
    expect((await application.app.request("/")).status).toBe(200);
    expect(query).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(1);
    application.beginDrain();
    expect((await application.app.request("/healthz/ready")).status).toBe(503);
    expect((await application.app.request("/healthz/live")).status).toBe(200);
    expect((await application.app.request("/")).status).toBe(503);
    expect(end).not.toHaveBeenCalled();
    await application.close();
    expect(end).not.toHaveBeenCalled();
  });

  it("serves startup and delegates health method handling to the kit", async () => {
    const application = createApplication(mockPool().pool);
    expect((await application.app.request("/healthz/startup")).status).toBe(200);
    const head = await application.app.request("/healthz/startup", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await application.app.request("/healthz/startup", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    application.beginDrain();
    application.beginDrain();
    expect(await (await application.app.request("/healthz/ready")).json()).toMatchObject({
      status: "fail",
      checks: {},
    });
    expect((await application.app.request("/healthz/startup")).status).toBe(200);
  });

  it("fails readiness without failing liveness or exposing driver errors", async () => {
    const application = createApplication(mockPool(true).pool);
    const response = await application.app.request("/healthz/ready");
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/secret|internal-host|password/);
    expect((await application.app.request("/healthz/live")).status).toBe(200);
    expect(await (await application.app.request("/")).text()).not.toContain("secret");
  });
});

describe("shutdown", () => {
  it("is idempotent and drains before closing HTTP and then the shared pool", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const forceExit = vi.fn();
    const shutdown = createShutdown({
      beginDrain: () => {
        events.push("drain");
      },
      closeServer: async () => {
        events.push("server");
      },
      closeKit: async () => {
        events.push("kit");
      },
      closePool: async () => {
        events.push("pool");
      },
      forceExit,
      drainMs: 5_000,
      deadlineMs: 25_000,
    });
    const first = shutdown();
    expect(shutdown()).toBe(first);
    expect(events).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    expect(events).toEqual(["drain", "server", "kit", "pool"]);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(forceExit).not.toHaveBeenCalled();
  });

  it("enforces a hard deadline when active requests cannot finish", async () => {
    vi.useFakeTimers();
    const forceExit = vi.fn();
    const closeKit = vi.fn();
    const closePool = vi.fn();
    const shutdown = createShutdown({
      beginDrain: vi.fn(),
      closeServer: () => new Promise<void>(() => {}),
      closeKit,
      closePool,
      forceExit,
      drainMs: 5_000,
      deadlineMs: 25_000,
    });
    void shutdown();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(forceExit).toHaveBeenCalledOnce();
    expect(closeKit).not.toHaveBeenCalled();
    expect(closePool).not.toHaveBeenCalled();
  });

  it("rejects on the kit close deadline before the hard deadline when a check hangs", async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { pool, query, end } = mockPool();
    query.mockImplementation(() => new Promise(() => {}));
    const application = createApplication(pool);
    application.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledOnce();
    const forceExit = vi.fn();
    const shutdown = createShutdown({
      beginDrain: application.beginDrain,
      closeServer: async () => {},
      closeKit: application.close,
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
    expect(error).toMatchObject({ timeoutMs: 5_000 });
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      "Health checks exceeded the 5000ms close deadline",
    );
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(forceExit).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
