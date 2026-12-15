import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { createHealthKit } from "healthzkit";
import { upstashAdapter } from "../src/upstash.ts";

afterEach(() => {
  vi.doUnmock("@upstash/redis");
  vi.resetModules();
});

type ClientConfig = { url: string; token: string; signal?: () => AbortSignal };

function setup(settleOnAbort = true) {
  let signal: AbortSignal | undefined;
  let rejectOperation: (error: unknown) => void = () => {};
  const driverError = new Error("request failed");
  const abort = vi.fn((reason: unknown) => {
    if (settleOnAbort) rejectOperation(reason);
  });
  const operation = vi.fn<() => Promise<unknown>>().mockResolvedValue("PONG");
  // Mirrors @upstash/redis: auto-pipelining defers the request, HttpClient#request
  // reads the function form then, an aborted signal rejects fetch with its reason,
  // and the request is not retried.
  async function request(config: ClientConfig): Promise<unknown> {
    await Promise.resolve();
    await Promise.resolve();
    const current = config.signal?.();
    signal = current;
    if (current?.aborted) return Promise.reject(current.reason);
    const onAbort = () => abort(current!.reason);
    current?.addEventListener("abort", onAbort, { once: true });
    return operation().finally(() => current?.removeEventListener("abort", onAbort));
  }
  const ping = vi.fn((config: ClientConfig) => request(config));
  const exec = vi.fn((config: ClientConfig, _args: unknown) => request(config));
  const construct = vi.fn(function (config: ClientConfig) {
    return {
      ping: () => ping(config),
      exec: (args: unknown) => exec(config, args),
    };
  });
  vi.doMock("@upstash/redis", () => ({ Redis: construct }));
  const metadata = vi.fn(() => ({ fresh: true }));
  const adapter = upstashAdapter({ url: "https://example.upstash.io", token: "token", metadata });
  return {
    adapter,
    operation,
    ping,
    exec,
    abort,
    construct,
    metadata,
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
      rejectOperation(driverError);
    },
  };
}

describe("Upstash cancellation on the adapter-owned client", () => {
  test("rejects the request with the context reason and skips metadata", async () => {
    const state = setup();
    await state.adapter.check();
    state.metadata.mockClear();
    state.hang();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = state.adapter.check({ signal: controller.signal });
    await vi.waitFor(() => expect(state.operation).toHaveBeenCalledTimes(2));
    expect(state.signal).toBe(controller.signal);
    const reason = new Error("caller canceled");
    controller.abort(reason);
    expect(await pending).toMatchObject({ status: "fail", error: reason });
    expect(state.abort).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(state.metadata).not.toHaveBeenCalled();
    expect((await state.adapter.check()).status).toBe("ok");
    expect(state.signal).toBeUndefined();
  });

  test("forwards the signal to exec for a custom command", async () => {
    const state = setup();
    const controller = new AbortController();
    const adapter = upstashAdapter({
      url: "https://example.upstash.io",
      token: "token",
      command: "ECHO hi",
    });
    expect((await adapter.check({ signal: controller.signal })).status).toBe("ok");
    expect(state.exec).toHaveBeenCalledWith(expect.anything(), ["ECHO", "hi"]);
    expect(state.signal).toBe(controller.signal);
  });

  test("does not send a request for an already aborted context", async () => {
    const state = setup();
    const controller = new AbortController();
    const reason = new Error("already canceled");
    controller.abort(reason);
    expect(await state.adapter.check({ signal: controller.signal })).toMatchObject({
      status: "fail",
      error: reason,
    });
    expect(state.operation).not.toHaveBeenCalled();
    expect(state.ping).not.toHaveBeenCalled();
  });

  test("scopes each signal to its own check", async () => {
    const state = setup();
    state.hang();
    const first = new AbortController();
    const second = new AbortController();
    const aborted = state.adapter.check({ signal: first.signal });
    const other = state.adapter.check({ signal: second.signal });
    await vi.waitFor(() => expect(state.operation).toHaveBeenCalledTimes(2));
    const reason = new Error("first canceled");
    first.abort(reason);
    expect(await aborted).toMatchObject({ status: "fail", error: reason });
    expect(await other).toMatchObject({ status: "ok" });
    expect(state.abort).toHaveBeenCalledOnce();
    expect(second.signal.aborted).toBe(false);
  });

  test("reuses one unsignalled client for checks without a context", async () => {
    const state = setup();
    expect((await state.adapter.check()).status).toBe("ok");
    expect((await state.adapter.check()).status).toBe("ok");
    expect(state.construct).toHaveBeenCalledOnce();
    expect(state.construct.mock.calls[0][0].signal).toBeUndefined();
    expect(state.signal).toBeUndefined();
  });

  test.each([true, false])(
    "deadline recovery waits for request settlement (prompt: %s)",
    async (prompt) => {
      const state = setup(prompt);
      await state.adapter.check();
      state.operation.mockClear();
      state.hang();
      vi.useFakeTimers();
      const kit = createHealthKit({
        checks: [
          {
            name: "upstash",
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
          expect(JSON.parse(response.body).checks.upstash.error).toBe(
            'Check "upstash" timed out after 25ms',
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
        expect(JSON.parse(fresh.body).checks.upstash.metadata.fresh).toBe(true);
        expect(state.operation).toHaveBeenCalledTimes(2);
      } finally {
        kit.stop();
        vi.useRealTimers();
      }
    },
  );

  test("kit.close() rejects an in-flight request", async () => {
    const state = setup(true);
    await state.adapter.check();
    state.operation.mockClear();
    state.hang();
    const kit = createHealthKit({
      checks: [{ name: "upstash", type: ["readiness"], timeout: 60_000, adapter: state.adapter }],
    });

    const pending = kit.checkReadiness();
    await vi.waitFor(() => expect(state.operation).toHaveBeenCalledOnce());
    expect(state.signal?.aborted).toBe(false);

    const closing = kit.close();
    expect(state.signal?.aborted).toBe(true);
    expect(state.abort).toHaveBeenCalledOnce();
    const result = await pending;
    expect(result.status).toBe("fail");
    expect(result.checks.upstash.error).toBe("HealthKit is closing");
    await closing;
  });
});

describe("Upstash on a supplied client", () => {
  test("passes no signal and keeps waiting for the client after an abort", async () => {
    const { construct } = setup();
    let resolvePing: (value: string) => void = () => {};
    const ping = vi.fn(
      (..._args: unknown[]) =>
        new Promise<string>((resolve) => {
          resolvePing = resolve;
        }),
    );
    const exec = vi.fn();
    const metadata = vi.fn((_client: unknown, signal?: AbortSignal) => ({
      aborted: signal?.aborted,
    }));
    const adapter = upstashAdapter({ client: { ping, exec } as never, metadata });
    const controller = new AbortController();
    const pending = adapter.check({ signal: controller.signal });
    await vi.waitFor(() => expect(ping).toHaveBeenCalledOnce());
    expect(ping).toHaveBeenCalledWith();
    controller.abort(new Error("caller canceled"));
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    resolvePing("PONG");
    expect(await pending).toMatchObject({ status: "ok", metadata: { aborted: true } });
    expect(metadata).toHaveBeenCalledWith(expect.anything(), controller.signal);
    expect(construct).not.toHaveBeenCalled();
  });
});
