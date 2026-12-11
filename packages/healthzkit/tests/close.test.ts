import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createHealthKit } from "../src/healthkit.ts";
import type { AdapterResult, CheckContext, HealthAdapter } from "../src/types.ts";

afterEach(() => vi.useRealTimers());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function kitWith(adapter: HealthAdapter, scheduled = false) {
  return createHealthKit({
    checks: [
      {
        name: "db",
        type: ["readiness"],
        adapter,
        timeout: 10,
        ...(scheduled && { schedule: { intervalMs: 20 } }),
      },
    ],
  });
}

describe("terminal close", () => {
  test("keeps accepted HTTP output filtered while close waits for completion", async () => {
    const work = deferred<AdapterResult>();
    const dispose = vi.fn();
    const kit = createHealthKit({
      output: { exposeError: false, exposeMetadata: ["/region"] },
      checks: [
        { name: "db", type: ["readiness"], adapter: { check: () => work.promise, dispose } },
      ],
    });
    const pending = kit.handleReadiness();
    const closing = kit.close();
    expect(dispose).not.toHaveBeenCalled();
    work.resolve({
      status: "ok",
      error: "private-error",
      metadata: { region: "local", secret: "private-value" },
    });
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers["Cache-Control"]).toBe("no-store");
    expect(JSON.parse(response.body).checks.db.metadata).toEqual({ region: "local" });
    expect(response.body).not.toContain("private-");
    await closing;
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("is promise-idempotent, deduplicates adapters, and supports check-only adapters", async () => {
    const dispose = vi.fn();
    const adapter = { check: async () => ({ status: "ok" as const }), dispose };
    const kit = createHealthKit({
      checks: [
        { name: "a", type: ["readiness"], adapter },
        { name: "b", type: ["readiness"], adapter },
        { name: "c", type: ["readiness"], adapter: { check: adapter.check } },
      ],
    });
    const closing = kit.close();
    expect(kit.close()).toBe(closing);
    await closing;
    await kit.close();
    expect(dispose).toHaveBeenCalledOnce();
    expect(() => kit.start()).toThrow("HealthKit is closed");
    await expect(kit.handleReadiness()).rejects.toThrow("HealthKit is closed");
    await expect(kit.handleLiveness()).rejects.toThrow("HealthKit is closed");
    await expect(kit.handleRequest({ path: "/healthz/ready" })).rejects.toThrow(
      "HealthKit is closed",
    );
    await expect(kit.handleRequest({ path: "/healthz/ready", method: "POST" })).rejects.toThrow(
      "HealthKit is closed",
    );
    expect(await kit.handleRequest({ path: "/other" })).toBeNull();
  });

  test.each(["http", "structured"] as const)(
    "preserves accepted scheduled success during close (%s)",
    async (api) => {
      vi.useFakeTimers();
      const work = deferred<AdapterResult>();
      const check = vi.fn(() => work.promise);
      const dispose = vi.fn();
      const kit = kitWith({ check, dispose }, true);
      kit.start();
      const response = api === "http" ? kit.handleReadiness() : kit.checkReadiness();
      const closing = kit.close();
      await vi.advanceTimersByTimeAsync(1);
      expect(dispose).not.toHaveBeenCalled();
      work.resolve({ status: "ok", metadata: { recovered: true } });
      expect((await response).status).toBe(api === "http" ? 200 : "ok");
      await closing;
      expect(dispose).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(100);
      expect(check).toHaveBeenCalledOnce();
    },
  );

  test("rejects every public check API as soon as close begins", async () => {
    const kit = kitWith({ check: async () => ({ status: "ok" }) });
    const closing = kit.close();
    for (const check of [
      () => kit.checkLiveness(),
      () => kit.checkReadiness(),
      () => kit.checkStartup(),
      () => kit.handleStartup(),
    ]) {
      await expect(check()).rejects.toThrow("HealthKit is closed");
    }
    await closing;
  });

  test("waits for accepted structured calls after their response timeout", async () => {
    vi.useFakeTimers();
    const work = deferred<AdapterResult>();
    const dispose = vi.fn();
    const kit = kitWith({ check: () => work.promise, dispose });
    const response = kit.checkReadiness();
    const closing = kit.close();
    await vi.advanceTimersByTimeAsync(20);
    expect((await response).status).toBe("fail");
    expect(dispose).not.toHaveBeenCalled();
    work.resolve({ status: "ok" });
    await closing;
    expect(dispose).toHaveBeenCalledOnce();
  });

  test.each([false, true])(
    "waits for underlying work past its deadline (scheduled=%s)",
    async (scheduled) => {
      vi.useFakeTimers();
      const work = deferred<AdapterResult>();
      const check = vi.fn(() => work.promise);
      const dispose = vi.fn();
      const kit = kitWith({ check, dispose }, scheduled);
      if (scheduled) kit.start();
      const response = kit.handleReadiness();
      // Close immediately, before the request has reached its first check.
      const closing = kit.close();
      let closed = false;
      void closing.then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(100);
      expect((await response).status).toBe(503);
      expect(check).toHaveBeenCalledOnce();
      expect(dispose).not.toHaveBeenCalled();
      expect(closed).toBe(false);
      work.resolve({ status: "ok" });
      await closing;
      expect(dispose).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(100);
      expect(check).toHaveBeenCalledOnce();
    },
  );

  test("waits for previously timed-out work even after stop", async () => {
    vi.useFakeTimers();
    const work = deferred<AdapterResult>();
    const dispose = vi.fn();
    const kit = kitWith({ check: () => work.promise, dispose });
    const response = kit.handleReadiness();
    await vi.advanceTimersByTimeAsync(10);
    await response;
    kit.stop();
    const closing = kit.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispose).not.toHaveBeenCalled();
    work.resolve({ status: "ok" });
    await closing;
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("attempts all cleanup hooks and preserves errors without retrying", async () => {
    const errors = [new Error("first"), new Error("second")];
    const disposers = errors.map((error) =>
      vi.fn(() => {
        throw error;
      }),
    );
    const successful = vi.fn();
    const kit = createHealthKit({
      checks: [...disposers, successful].map((dispose, i) => ({
        name: String(i),
        type: ["readiness"],
        adapter: {
          check: async () => ({ status: "ok" }),
          dispose,
        },
      })),
    });
    const closing = kit.close();
    await expect(closing).rejects.toMatchObject({ name: "AggregateError", errors });
    expect(kit.close()).toBe(closing);
    for (const dispose of [...disposers, successful]) expect(dispose).toHaveBeenCalledOnce();
  });

  test("stop remains reusable and does not dispose", async () => {
    const dispose = vi.fn();
    const kit = kitWith({ check: async () => ({ status: "ok" }), dispose });
    kit.start();
    kit.stop();
    kit.start();
    kit.stop();
    expect((await kit.handleReadiness()).status).toBe(200);
    expect(dispose).not.toHaveBeenCalled();
    await kit.close();
  });

  test.each([false, true])(
    "aborts in-flight check signals as soon as close starts and waits for cleanup before dispose (scheduled=%s)",
    async (scheduled) => {
      vi.useFakeTimers();
      let signal: AbortSignal | undefined;
      let releaseConnection!: () => void;
      const client = {
        closed: false,
        query: vi.fn(async () => {
          if (client.closed) throw new Error("client closed");
          return "ok";
        }),
        end: vi.fn(() => {
          client.closed = true;
        }),
      };
      const onAbort = vi.fn();
      const dispose = vi.fn();
      const check = vi.fn((context?: CheckContext) => {
        signal = context?.signal;
        return new Promise<AdapterResult>((resolve) => {
          context?.signal.addEventListener(
            "abort",
            () => {
              onAbort(context.signal.reason);
              releaseConnection = () =>
                resolve({
                  status: "fail",
                  error:
                    context.signal.reason instanceof Error
                      ? context.signal.reason
                      : new Error(String(context.signal.reason)),
                });
            },
            { once: true },
          );
        });
      });

      const kit = createHealthKit({
        checks: [
          {
            name: "db",
            type: ["readiness"],
            adapter: { check, dispose },
            timeout: 60_000,
            ...(scheduled && { schedule: { intervalMs: 100 } }),
          },
        ],
      });

      if (scheduled) kit.start();
      const pending = kit.checkReadiness();
      await vi.advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledOnce();
      expect(signal?.aborted).toBe(false);

      const closing = kit.close();
      expect(signal?.aborted).toBe(true);
      expect(signal?.reason).toBeInstanceOf(Error);
      expect((signal!.reason as Error).message).toBe("HealthKit is closing");
      expect(onAbort).toHaveBeenCalledOnce();
      expect(dispose).not.toHaveBeenCalled();

      // Dispose must wait until the aborted check finishes releasing its borrowed connection.
      await vi.advanceTimersByTimeAsync(0);
      expect(dispose).not.toHaveBeenCalled();

      releaseConnection();
      const result = await pending;
      expect(result.status).toBe("fail");
      expect(result.checks.db.error).toBe("HealthKit is closing");
      await closing;
      expect(dispose).toHaveBeenCalledOnce();
      expect(client.end).not.toHaveBeenCalled();
      expect(await client.query()).toBe("ok");
    },
  );

  test("aborts a check that ignores the signal and still waits for settlement before dispose", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const work = deferred<AdapterResult>();
    const dispose = vi.fn();
    const kit = kitWith({
      check: (context) => {
        signal = context?.signal;
        return work.promise;
      },
      dispose,
    });

    const pending = kit.checkReadiness();
    await vi.advanceTimersByTimeAsync(0);
    expect(signal).toBeDefined();
    expect(signal?.aborted).toBe(false);

    const closing = kit.close();
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBeInstanceOf(Error);
    expect((signal!.reason as Error).message).toBe("HealthKit is closing");

    await vi.advanceTimersByTimeAsync(20);
    expect((await pending).status).toBe("fail");
    expect(dispose).not.toHaveBeenCalled();

    work.resolve({ status: "ok" });
    await closing;
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("waits for both abort-aware and signal-ignoring checks before disposing any adapter", async () => {
    vi.useFakeTimers();
    const slowWork = deferred<AdapterResult>();
    const fastDispose = vi.fn();
    const slowDispose = vi.fn();
    let fastSignal: AbortSignal | undefined;
    let slowSignal: AbortSignal | undefined;

    const kit = createHealthKit({
      checks: [
        {
          name: "fast",
          type: ["readiness"],
          timeout: 60_000,
          adapter: {
            check: (context) => {
              fastSignal = context?.signal;
              return new Promise<AdapterResult>((_resolve, reject) => {
                context?.signal.addEventListener("abort", () => reject(context.signal.reason), {
                  once: true,
                });
              });
            },
            dispose: fastDispose,
          },
        },
        {
          name: "slow",
          type: ["readiness"],
          timeout: 20,
          adapter: {
            check: (context) => {
              slowSignal = context?.signal;
              return slowWork.promise;
            },
            dispose: slowDispose,
          },
        },
      ],
    });

    const pending = kit.checkReadiness();
    await vi.advanceTimersByTimeAsync(0);
    expect(fastSignal).toBeDefined();
    expect(slowSignal).toBeDefined();

    const closing = kit.close();
    expect(fastSignal?.aborted).toBe(true);
    expect(slowSignal?.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(25);
    expect((await pending).status).toBe("fail");
    expect(fastDispose).not.toHaveBeenCalled();
    expect(slowDispose).not.toHaveBeenCalled();

    slowWork.resolve({ status: "ok" });
    await closing;
    expect(fastDispose).toHaveBeenCalledOnce();
    expect(slowDispose).toHaveBeenCalledOnce();
  });

  test("preserves an existing timeout abort reason when close starts afterward", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const onAbort = vi.fn();
    const work = deferred<AdapterResult>();
    const dispose = vi.fn();
    const kit = kitWith({
      check: (context) => {
        signal = context?.signal;
        context?.signal.addEventListener("abort", onAbort);
        return work.promise;
      },
      dispose,
    });

    const pending = kit.checkReadiness();
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBeInstanceOf(Error);
    expect((signal!.reason as Error).message).toBe('Check "db" timed out after 10ms');
    expect(onAbort).toHaveBeenCalledOnce();

    const closing = kit.close();
    expect((signal!.reason as Error).message).toBe('Check "db" timed out after 10ms');
    expect(onAbort).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();

    work.resolve({ status: "ok" });
    await closing;
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("beginDrain and stop do not abort in-flight check signals, while close does", async () => {
    let signal: AbortSignal | undefined;
    const onAbort = vi.fn();
    const kit = createHealthKit({
      checks: [
        {
          name: "db",
          type: ["readiness"],
          timeout: 60_000,
          schedule: { intervalMs: 1_000 },
          adapter: {
            check: (context) => {
              signal = context?.signal;
              return new Promise<AdapterResult>((_resolve, reject) => {
                context?.signal.addEventListener(
                  "abort",
                  () => {
                    onAbort();
                    reject(context.signal.reason);
                  },
                  { once: true },
                );
              });
            },
          },
        },
      ],
    });

    kit.start();
    await Promise.resolve();
    expect(signal).toBeDefined();

    kit.beginDrain();
    expect(signal?.aborted).toBe(false);
    expect(onAbort).not.toHaveBeenCalled();

    kit.stop();
    expect(signal?.aborted).toBe(false);
    expect(onAbort).not.toHaveBeenCalled();

    const closing = kit.close();
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBeInstanceOf(Error);
    expect((signal!.reason as Error).message).toBe("HealthKit is closing");
    expect(onAbort).toHaveBeenCalledOnce();
    await closing;
  });

  test("marks the kit closed before invoking abort listeners", async () => {
    let signal: AbortSignal | undefined;
    let reentrantClose: Promise<void> | undefined;
    let startError: unknown;
    let probeRejection: Promise<unknown> | undefined;

    const kit = createHealthKit({
      checks: [
        {
          name: "db",
          type: ["readiness"],
          timeout: 60_000,
          adapter: {
            check: (context) => {
              signal = context?.signal;
              return new Promise<AdapterResult>((_resolve, reject) => {
                context?.signal.addEventListener(
                  "abort",
                  () => {
                    reentrantClose = kit.close();
                    try {
                      kit.start();
                    } catch (error) {
                      startError = error;
                    }
                    probeRejection = kit.handleReadiness();
                    reject(context.signal.reason);
                  },
                  { once: true },
                );
              });
            },
          },
        },
      ],
    });

    const pending = kit.checkReadiness();
    await Promise.resolve();
    expect(signal).toBeDefined();

    const closing = kit.close();
    expect(reentrantClose).toBe(closing);
    expect(startError).toBeInstanceOf(Error);
    expect((startError as Error).message).toBe("HealthKit is closed");
    await expect(probeRejection).rejects.toThrow("HealthKit is closed");
    await pending;
    await closing;
  });

  test("suppresses telemetry hooks for checks aborted or settling during close", async () => {
    let signal: AbortSignal | undefined;
    let firstRun = true;
    const onCheckComplete = vi.fn();
    const onStatusChange = vi.fn();
    const kit = createHealthKit({
      checks: [
        {
          name: "db",
          type: ["readiness"],
          timeout: 60_000,
          adapter: {
            check: (context) => {
              if (firstRun) {
                firstRun = false;
                return Promise.resolve({ status: "ok" });
              }
              signal = context?.signal;
              return new Promise<AdapterResult>((_resolve, reject) => {
                context?.signal.addEventListener("abort", () => reject(context.signal.reason), {
                  once: true,
                });
              });
            },
          },
        },
      ],
      hooks: { onCheckComplete, onStatusChange },
    });

    // Establish an "ok" baseline before close starts.
    expect((await kit.checkReadiness()).status).toBe("ok");
    expect(onCheckComplete).toHaveBeenCalledOnce();
    expect(onStatusChange).not.toHaveBeenCalled();

    const pending = kit.checkReadiness();
    await Promise.resolve();
    expect(signal).toBeDefined();

    const closing = kit.close();
    const result = await pending;
    expect(result.status).toBe("fail");
    expect(result.checks.db.error).toBe("HealthKit is closing");
    await closing;

    expect(onCheckComplete).toHaveBeenCalledOnce();
    expect(onStatusChange).not.toHaveBeenCalled();
  });
});
