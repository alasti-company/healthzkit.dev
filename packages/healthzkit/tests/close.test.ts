import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createHealthKit, HealthKit, HealthKitCloseTimeoutError } from "../src/healthkit.ts";
import type { AdapterResult, CheckContext, HealthAdapter } from "../src/types.ts";

afterEach(() => vi.useRealTimers());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function kitWith(adapter: HealthAdapter, scheduled = false, closeTimeoutMs?: number) {
  return createHealthKit({
    closeTimeoutMs,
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

describe("close deadline", () => {
  test.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])(
    "rejects invalid closeTimeoutMs=%s at construction",
    (closeTimeoutMs) => {
      for (const create of [
        createHealthKit,
        (config: ConstructorParameters<typeof HealthKit>[0]) => new HealthKit(config),
      ]) {
        expect(() => create({ checks: [], closeTimeoutMs })).toThrow(
          new RangeError(
            "closeTimeoutMs must be an integer between 1 and 2147483647 milliseconds.",
          ),
        );
      }
    },
  );

  test.each([1, 2_147_483_647])("accepts closeTimeoutMs=%s", async (closeTimeoutMs) => {
    vi.useFakeTimers();
    await createHealthKit({ checks: [], closeTimeoutMs }).close();
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([false, true])(
    "rejects at the deadline and attempts cleanup with a pending check (scheduled=%s)",
    async (scheduled) => {
      vi.useFakeTimers();
      const work = deferred<AdapterResult>();
      const check = vi.fn(() => work.promise);
      const dispose = vi.fn();
      const kit = kitWith({ check, dispose }, scheduled, 25);
      if (scheduled) kit.start();
      const response = kit.checkReadiness();
      const closing = kit.close();
      const outcome = closing.catch((error: unknown) => error);
      expect(kit.close()).toBe(closing);
      await vi.advanceTimersByTimeAsync(24);
      expect((await response).status).toBe("fail");
      expect(dispose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const error = await outcome;
      expect(error).toBeInstanceOf(HealthKitCloseTimeoutError);
      expect(error).toMatchObject({
        name: "HealthKitCloseTimeoutError",
        message: "HealthKit close timed out after 25ms",
        timeoutMs: 25,
      });
      expect(dispose).toHaveBeenCalledOnce();
      expect(kit.close()).toBe(closing);
      expect(() => kit.start()).toThrow("HealthKit is closed");
      await expect(kit.checkReadiness()).rejects.toThrow("HealthKit is closed");
      // Late work settlement must not retry cleanup or restart scheduling.
      work.resolve({ status: "ok" });
      await vi.advanceTimersByTimeAsync(100);
      expect(check).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
      await expect(kit.close()).rejects.toBe(error);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  test.each([false, true])(
    "attempts every distinct disposer when cleanup hangs (pending check=%s)",
    async (pendingCheck) => {
      vi.useFakeTimers();
      const work = deferred<AdapterResult>();
      const cleanup = deferred<void>();
      const failure = new Error("cleanup failed");
      const hanging = vi.fn(() => cleanup.promise);
      const throwing = vi.fn(() => {
        throw failure;
      });
      const successful = vi.fn();
      const shared = { check: () => work.promise, dispose: hanging };
      const kit = createHealthKit({
        closeTimeoutMs: 25,
        checks: [
          shared,
          shared,
          { check: shared.check, dispose: throwing },
          { check: shared.check, dispose: successful },
        ].map((adapter, i) => ({
          name: String(i),
          type: ["readiness"],
          timeout: 10,
          adapter,
        })),
      });
      const response = pendingCheck ? kit.handleReadiness() : undefined;
      const closing = kit.close();
      const outcome = closing.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(24);
      expect(hanging).toHaveBeenCalledTimes(pendingCheck ? 0 : 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toBeInstanceOf(HealthKitCloseTimeoutError);
      for (const dispose of [hanging, throwing, successful]) expect(dispose).toHaveBeenCalledOnce();
      if (response) expect((await response).status).toBe(503);
      work.resolve({ status: "ok" });
      cleanup.resolve();
      // Late cleanup rejection is observed and the timeout rejection is retained.
      await vi.advanceTimersByTimeAsync(100);
      expect(kit.close()).toBe(closing);
      await expect(kit.close()).rejects.toBeInstanceOf(HealthKitCloseTimeoutError);
      for (const dispose of [hanging, throwing, successful]) expect(dispose).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  test("uses one deadline for pending work and disposal", async () => {
    vi.useFakeTimers();
    const work = deferred<AdapterResult>();
    const cleanup = deferred<void>();
    const dispose = vi.fn(() => cleanup.promise);
    const kit = kitWith({ check: () => work.promise, dispose }, false, 25);
    const response = kit.checkReadiness();
    const outcome = kit.close().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20);
    work.resolve({ status: "ok" });
    await vi.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5);
    expect(await outcome).toBeInstanceOf(HealthKitCloseTimeoutError);
    cleanup.resolve();
    await response;
  });

  test("bounds close before an accepted request's own timeout without settling that request", async () => {
    vi.useFakeTimers();
    const work = deferred<AdapterResult>();
    const dispose = vi.fn();
    const kit = createHealthKit({
      closeTimeoutMs: 25,
      checks: [
        {
          name: "db",
          type: ["readiness"],
          timeout: 100,
          adapter: { check: () => work.promise, dispose },
        },
      ],
    });
    let responded = false;
    const response = kit.checkReadiness();
    void response.then(() => {
      responded = true;
    });
    const outcome = kit.close().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(25);
    expect(await outcome).toBeInstanceOf(HealthKitCloseTimeoutError);
    expect(dispose).toHaveBeenCalledOnce();
    expect(responded).toBe(false);
    work.resolve({ status: "ok" });
    expect((await response).status).toBe("ok");
    expect(dispose).toHaveBeenCalledOnce();
  });

  test("clears the deadline after successful shutdown", async () => {
    vi.useFakeTimers();
    const work = deferred<AdapterResult>();
    const cleanup = deferred<void>();
    const dispose = vi.fn(() => cleanup.promise);
    const kit = kitWith({ check: () => work.promise, dispose }, false, 25);
    const response = kit.checkReadiness();
    const closing = kit.close();
    await vi.advanceTimersByTimeAsync(5);
    expect(dispose).not.toHaveBeenCalled();
    work.resolve({ status: "ok" });
    await response;
    await vi.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledOnce();
    cleanup.resolve();
    await closing;
    expect(vi.getTimerCount()).toBe(0);
  });

  test("retains AggregateError when disposal fails before the deadline", async () => {
    vi.useFakeTimers();
    const failure = new Error("cleanup failed");
    const kit = kitWith(
      {
        check: async () => ({ status: "ok" }),
        dispose: () => {
          throw failure;
        },
      },
      false,
      25,
    );
    const closing = kit.close();
    await expect(closing).rejects.toMatchObject({ name: "AggregateError", errors: [failure] });
    expect(kit.close()).toBe(closing);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("waits indefinitely for disposal when no deadline is configured", async () => {
    vi.useFakeTimers();
    const cleanup = deferred<void>();
    const dispose = vi.fn(() => cleanup.promise);
    const kit = kitWith({ check: async () => ({ status: "ok" }), dispose });
    let closed = false;
    const closing = kit.close();
    void closing.then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dispose).toHaveBeenCalledOnce();
    expect(closed).toBe(false);
    cleanup.resolve();
    await closing;
  });
});
