import { describe, expect, test, vi } from "vite-plus/test";
import { createHealthKit } from "healthzkit";
import { mongodbAdapter } from "../src/mongodb.ts";
import { mongooseAdapter } from "../src/mongoose.ts";

function setup(settleOnAbort = true) {
  let signal: AbortSignal | undefined;
  let rejectOperation: (error: Error) => void = () => {};
  const abortError = new Error("driver command aborted");
  const abort = vi.fn(() => {
    if (settleOnAbort) rejectOperation(abortError);
  });
  const operation = vi.fn<() => Promise<unknown>>().mockResolvedValue({ ok: 1 });
  const command = vi.fn((_command: unknown, options?: { signal?: AbortSignal }) => {
    signal = options?.signal;
    const pending = operation();
    signal?.addEventListener("abort", abort, { once: true });
    return pending.finally(() => signal?.removeEventListener("abort", abort));
  });
  const close = vi.fn();
  const connect = vi.fn().mockResolvedValue(undefined);
  const metadata = vi.fn(() => ({ fresh: true }));
  const mongo = {
    connect,
    close,
    db: () => ({ command }),
  };
  const mongoose = {
    readyState: 1,
    close,
    db: { admin: () => ({ command }) },
  };
  return {
    operation,
    abort,
    close,
    connect,
    metadata,
    command,
    mongodb: mongodbAdapter({ client: mongo as never, metadata }),
    mongoose: mongooseAdapter({ connection: mongoose as never, metadata }),
    get signal() {
      return signal;
    },
    hang() {
      operation.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectOperation = reject;
          }),
      );
    },
    settle() {
      rejectOperation(abortError);
    },
  };
}

describe.each([
  ["MongoDB", "mongodb"],
  ["Mongoose", "mongoose"],
] as const)("%s cancellation", (label, key) => {
  test("preserves the context reason and skips metadata without closing the client", async () => {
    const state = setup();
    const adapter = state[key];
    await adapter.check();
    state.metadata.mockClear();
    state.hang();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = adapter.check({ signal: controller.signal });
    await vi.waitFor(() => expect(state.operation).toHaveBeenCalledTimes(2));
    expect(state.signal).toBe(controller.signal);
    const reason = new Error("caller canceled");
    controller.abort(reason);
    expect(await pending).toMatchObject({ status: "fail", error: reason });
    expect(state.abort).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(state.metadata).not.toHaveBeenCalled();
    expect(state.close).not.toHaveBeenCalled();
    expect((await adapter.check()).status).toBe("ok");
  });

  test("does not start the ping for an already aborted context", async () => {
    const state = setup();
    const controller = new AbortController();
    const reason = new Error("already canceled");
    controller.abort(reason);
    expect(await state[key].check({ signal: controller.signal })).toMatchObject({
      status: "fail",
      error: reason,
    });
    expect(state.operation).not.toHaveBeenCalled();
    expect(state.close).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    "deadline recovery waits for command settlement (prompt: %s)",
    async (prompt) => {
      const state = setup(prompt);
      const adapter = state[key];
      await adapter.check();
      state.operation.mockClear();
      state.hang();
      vi.useFakeTimers();
      const kit = createHealthKit({
        checks: [
          {
            name: label,
            type: ["readiness", "liveness"],
            timeout: 25,
            adapter,
          },
        ],
      });
      try {
        const first = kit.handleReadiness();
        const second = kit.handleLiveness();
        await vi.advanceTimersByTimeAsync(25);
        for (const response of await Promise.all([first, second])) {
          expect(response.status).toBe(503);
          expect(JSON.parse(response.body).checks[label].error).toBe(
            `Check "${label}" timed out after 25ms`,
          );
        }
        expect(state.abort).toHaveBeenCalledOnce();
        expect(state.operation).toHaveBeenCalledOnce();
        if (!prompt) {
          for (let i = 0; i < 3; i++) expect((await kit.handleReadiness()).status).toBe(503);
          expect(state.operation).toHaveBeenCalledOnce();
          state.settle();
          await vi.advanceTimersByTimeAsync(0);
        }
        const fresh = await kit.handleReadiness();
        expect(fresh.status).toBe(200);
        expect(JSON.parse(fresh.body).checks[label].metadata.fresh).toBe(true);
        expect(state.operation).toHaveBeenCalledTimes(2);
        expect(state.close).not.toHaveBeenCalled();
      } finally {
        kit.stop();
        vi.useRealTimers();
      }
    },
  );

  test("kit.close() aborts an in-flight ping and leaves a supplied client usable", async () => {
    const state = setup(true);
    const adapter = state[key];
    await adapter.check();
    state.operation.mockClear();
    state.hang();

    const kit = createHealthKit({
      checks: [
        {
          name: label,
          type: ["readiness"],
          timeout: 60_000,
          adapter,
        },
      ],
    });

    const pending = kit.checkReadiness();
    await vi.waitFor(() => expect(state.operation).toHaveBeenCalledOnce());
    expect(state.signal?.aborted).toBe(false);

    const closing = kit.close();
    expect(state.signal?.aborted).toBe(true);
    expect(state.signal?.reason).toBeInstanceOf(Error);
    expect((state.signal!.reason as Error).message).toBe("HealthKit is closing");
    expect(state.abort).toHaveBeenCalledOnce();

    const result = await pending;
    expect(result.status).toBe("fail");
    expect(result.checks[label].error).toBe("HealthKit is closing");

    await closing;
    expect(state.close).not.toHaveBeenCalled();
    expect(await state.command({ ping: 1 })).toEqual({ ok: 1 });
  });
});
