import { describe, expect, test, vi } from "vite-plus/test";
import { createHealthKit } from "healthzkit";
import { nodeRedisAdapter } from "../src/redis.ts";

function setup(settleOnAbort = true) {
  let signal: AbortSignal | undefined;
  let legacySignal: AbortSignal | undefined;
  let rejectOperation: (error: Error) => void = () => {};
  const abortError = new Error("client command aborted");
  const abort = vi.fn(() => {
    if (settleOnAbort) rejectOperation(abortError);
  });
  const operation = vi.fn<() => Promise<unknown>>().mockResolvedValue("PONG");
  const sendCommand = vi.fn(
    (_args: unknown, options?: { abortSignal?: AbortSignal; signal?: AbortSignal }) => {
      signal = options?.abortSignal;
      legacySignal = options?.signal;
      const pending = operation();
      signal?.addEventListener("abort", abort, { once: true });
      return pending.finally(() => signal?.removeEventListener("abort", abort));
    },
  );
  const quit = vi.fn();
  const connect = vi.fn();
  const metadata = vi.fn(() => ({ fresh: true }));
  const adapter = nodeRedisAdapter({
    client: { sendCommand, isOpen: true, connect, quit } as never,
    metadata,
  });
  return {
    adapter,
    operation,
    sendCommand,
    abort,
    quit,
    connect,
    metadata,
    get signal() {
      return signal;
    },
    get legacySignal() {
      return legacySignal;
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

describe("node-redis cancellation", () => {
  test("preserves the context reason and skips metadata without destroying the client", async () => {
    const state = setup();
    await state.adapter.check();
    state.metadata.mockClear();
    state.hang();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = state.adapter.check({ signal: controller.signal });
    await vi.waitFor(() => expect(state.operation).toHaveBeenCalledTimes(2));
    expect(state.signal).toBe(controller.signal);
    expect(state.legacySignal).toBe(controller.signal);
    const reason = new Error("caller canceled");
    controller.abort(reason);
    expect(await pending).toMatchObject({ status: "fail", error: reason });
    expect(state.abort).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(state.metadata).not.toHaveBeenCalled();
    expect(state.quit).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    expect((await state.adapter.check()).status).toBe("ok");
  });

  test("does not start the command for an already aborted context", async () => {
    const state = setup();
    const controller = new AbortController();
    const reason = new Error("already canceled");
    controller.abort(reason);
    expect(await state.adapter.check({ signal: controller.signal })).toMatchObject({
      status: "fail",
      error: reason,
    });
    expect(state.operation).not.toHaveBeenCalled();
    expect(state.quit).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    "deadline recovery waits for command settlement (prompt: %s)",
    async (prompt) => {
      const state = setup(prompt);
      await state.adapter.check();
      state.operation.mockClear();
      state.hang();
      vi.useFakeTimers();
      const kit = createHealthKit({
        checks: [
          {
            name: "redis",
            type: ["readiness", "liveness"],
            timeout: 25,
            adapter: state.adapter,
          },
        ],
      });
      try {
        const first = kit.handleReadiness();
        const second = kit.handleLiveness();
        await vi.advanceTimersByTimeAsync(25);
        for (const response of await Promise.all([first, second])) {
          expect(response.status).toBe(503);
          expect(JSON.parse(response.body).checks.redis.error).toBe(
            'Check "redis" timed out after 25ms',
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
        expect(JSON.parse(fresh.body).checks.redis.metadata.fresh).toBe(true);
        expect(state.operation).toHaveBeenCalledTimes(2);
        expect(state.quit).not.toHaveBeenCalled();
      } finally {
        kit.stop();
        vi.useRealTimers();
      }
    },
  );

  test("kit.close() aborts an in-flight command and leaves a supplied client usable", async () => {
    const state = setup(true);
    await state.adapter.check();
    state.operation.mockClear();
    state.hang();

    const kit = createHealthKit({
      checks: [
        {
          name: "redis",
          type: ["readiness"],
          timeout: 60_000,
          adapter: state.adapter,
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
    expect(result.checks.redis.error).toBe("HealthKit is closing");

    await closing;
    expect(state.quit).not.toHaveBeenCalled();
    expect(await state.sendCommand(["PING"])).toBe("PONG");
  });
});
