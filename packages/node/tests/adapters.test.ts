import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { memoryUsage } from "node:process";
import { statfs } from "node:fs/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { memoryAdapter, diskAdapter, eventLoopAdapter } from "../src/index.ts";

const rss = vi.hoisted(() => vi.fn());

vi.mock("node:process", () => ({ memoryUsage: Object.assign(vi.fn(), { rss }) }));
vi.mock("node:fs/promises", () => ({ statfs: vi.fn() }));
vi.mock("node:perf_hooks", () => ({
  performance: { now: () => Date.now() },
  monitorEventLoopDelay: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("memory", () => {
  it("uses an inclusive RSS byte budget and selects heap explicitly", async () => {
    rss.mockReturnValue(100);
    const adapter = memoryAdapter({ maxBytes: 100 });
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 100, maxBytes: 100 },
    });
    rss.mockReturnValue(101);
    expect((await adapter.check()).status).toBe("fail");
    vi.mocked(memoryUsage).mockReturnValue({
      rss: 100,
      heapUsed: 50,
      heapTotal: 80,
      external: 10,
      arrayBuffers: 5,
    });
    expect((await memoryAdapter({ metric: "heapUsed", maxBytes: 50 }).check()).status).toBe("ok");
  });
  it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid byte threshold %s",
    (maxBytes) => {
      expect(() => memoryAdapter({ maxBytes })).toThrow();
    },
  );
  it("fails on a single sample over budget by default, with unchanged metadata", async () => {
    rss.mockReturnValue(101);
    expect(await memoryAdapter({ maxBytes: 100 }).check()).toEqual({
      status: "fail",
      metadata: { metric: "rss", usedBytes: 101, maxBytes: 100 },
    });
  });
  it("fails on the Nth consecutive sample over budget and recovers on the next good one", async () => {
    const adapter = memoryAdapter({ maxBytes: 100, failAfterConsecutive: 3 });
    rss.mockReturnValue(101);
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: { metric: "rss", usedBytes: 101, maxBytes: 100, failAfterConsecutive: 3 },
    });
    expect((await adapter.check()).status).toBe("ok");
    expect(await adapter.check()).toEqual({
      status: "fail",
      metadata: { metric: "rss", usedBytes: 101, maxBytes: 100, failAfterConsecutive: 3 },
    });
    expect((await adapter.check()).status).toBe("fail");
    rss.mockReturnValue(100);
    expect((await adapter.check()).status).toBe("ok");
    rss.mockReturnValue(101);
    expect((await adapter.check()).status).toBe("ok");
    expect((await adapter.check()).status).toBe("ok");
    expect((await adapter.check()).status).toBe("fail");
  });
  it("keeps a separate count per adapter", async () => {
    const first = memoryAdapter({ maxBytes: 100, failAfterConsecutive: 2 });
    const second = memoryAdapter({ maxBytes: 100, failAfterConsecutive: 2 });
    rss.mockReturnValue(101);
    expect((await first.check()).status).toBe("ok");
    expect((await second.check()).status).toBe("ok");
    expect((await first.check()).status).toBe("fail");
    expect((await second.check()).status).toBe("fail");
  });
  it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid failAfterConsecutive %s like maxBytes",
    (value) => {
      expect(() => memoryAdapter({ maxBytes: value })).toThrow(
        new RangeError("maxBytes must be a finite positive safe integer"),
      );
      expect(() => memoryAdapter({ maxBytes: 100, failAfterConsecutive: value })).toThrow(
        new RangeError("failAfterConsecutive must be a finite positive safe integer"),
      );
    },
  );
});

describe("disk", () => {
  const stats = {
    bsize: 4096n,
    frsize: 4096n,
    blocks: 100n,
    bavail: 10n,
    bfree: 20n,
    type: 0n,
    files: 1000n,
    ffree: 50n,
  };
  it("uses unprivileged available blocks, combines bounds, omits paths", async () => {
    vi.mocked(statfs).mockResolvedValue(stats);
    const adapter = diskAdapter({
      path: "/private/data",
      minAvailableBytes: 40960,
      minAvailablePercent: 10,
    });
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: {
        availableBytes: "40960",
        totalBytes: "409600",
        availablePercent: 10,
        minAvailableBytes: 40960,
        minAvailablePercent: 10,
      },
    });
    expect(statfs).toHaveBeenCalledWith("/private/data", { bigint: true });
    vi.mocked(statfs).mockResolvedValue({ ...stats, bavail: 9n });
    expect((await adapter.check()).status).toBe("fail");
  });
  it("passes an exact percentage boundary without rounding below the threshold", async () => {
    vi.mocked(statfs).mockResolvedValue({ ...stats, bavail: 29n });
    const adapter = diskAdapter({ path: ".", minAvailablePercent: 29 });
    expect(await adapter.check()).toMatchObject({
      status: "ok",
      metadata: { availablePercent: 29 },
    });
    vi.mocked(statfs).mockResolvedValue({ ...stats, bavail: 28n });
    expect((await adapter.check()).status).toBe("fail");
  });
  it("preserves large byte counts and fails unknown capacity", async () => {
    vi.mocked(statfs).mockResolvedValue({ ...stats, bsize: 2n ** 54n });
    expect(
      (await diskAdapter({ path: ".", minAvailableBytes: 1 }).check()).metadata?.availableBytes,
    ).toBe((10n * 2n ** 54n).toString());
    vi.mocked(statfs).mockResolvedValue({ ...stats, blocks: 0n });
    expect((await diskAdapter({ path: ".", minAvailableBytes: 1 }).check()).status).toBe("fail");
  });
  it("sanitizes filesystem errors and honors cancellation", async () => {
    vi.mocked(statfs).mockRejectedValue(new Error("secret-path"));
    const adapter = diskAdapter({ path: "/secret-path", minAvailableBytes: 1 });
    expect(String((await adapter.check()).error)).not.toContain("secret-path");
    vi.mocked(statfs).mockClear();
    expect((await adapter.check({ signal: AbortSignal.abort() })).status).toBe("fail");
    expect(statfs).not.toHaveBeenCalled();
  });
  it("fails an inode budget miss while the byte budget passes, without writing", async () => {
    vi.mocked(statfs).mockResolvedValue(stats);
    const adapter = diskAdapter({
      path: "/private/data",
      minAvailableBytes: 4096,
      minAvailableInodes: 51,
    });
    const result = await adapter.check();
    expect(result).toEqual({
      status: "fail",
      metadata: {
        availableBytes: "40960",
        totalBytes: "409600",
        availablePercent: 10,
        minAvailableBytes: 4096,
        availableInodes: "50",
        totalInodes: "1000",
        availableInodePercent: 5,
        minAvailableInodes: 51,
      },
    });
    expect(JSON.stringify(result)).not.toContain("/private/data");
    expect(statfs).toHaveBeenCalledTimes(1);
    expect(statfs).toHaveBeenCalledWith("/private/data", { bigint: true });
    vi.mocked(statfs).mockResolvedValue({ ...stats, ffree: 51n });
    expect((await adapter.check()).status).toBe("ok");
  });
  it("uses an inclusive inode percentage and can check inodes alone", async () => {
    vi.mocked(statfs).mockResolvedValue(stats);
    const adapter = diskAdapter({ path: ".", minAvailableInodePercent: 5 });
    expect(await adapter.check()).toMatchObject({
      status: "ok",
      metadata: { availableInodePercent: 5, minAvailableInodePercent: 5 },
    });
    vi.mocked(statfs).mockResolvedValue({ ...stats, ffree: 49n });
    expect((await adapter.check()).status).toBe("fail");
    vi.mocked(statfs).mockResolvedValue({ ...stats, ffree: 2n ** 60n + 1n, files: 2n ** 61n });
    expect((await adapter.check()).metadata?.availableInodes).toBe((2n ** 60n + 1n).toString());
  });
  it("fails safely on unknown inode counts only when an inode budget is set", async () => {
    vi.mocked(statfs).mockResolvedValue({ ...stats, files: 0n, ffree: 0n });
    const result = await diskAdapter({ path: "/secret-path", minAvailableInodes: 1 }).check();
    expect(result.status).toBe("fail");
    expect(String(result.error)).not.toContain("secret-path");
    vi.mocked(statfs).mockResolvedValue({ ...stats, ffree: 1001n });
    expect((await diskAdapter({ path: ".", minAvailableInodePercent: 1 }).check()).status).toBe(
      "fail",
    );
  });
  it("keeps byte-only checks unchanged when inode counts are unknown", async () => {
    vi.mocked(statfs).mockResolvedValue({ ...stats, files: 0n, ffree: 0n });
    expect(await diskAdapter({ path: ".", minAvailableBytes: 40960 }).check()).toEqual({
      status: "ok",
      metadata: {
        availableBytes: "40960",
        totalBytes: "409600",
        availablePercent: 10,
        minAvailableBytes: 40960,
      },
    });
  });
  it("fails on a single sample below budget by default, with unchanged metadata", async () => {
    vi.mocked(statfs).mockResolvedValue({ ...stats, bavail: 9n });
    expect(await diskAdapter({ path: ".", minAvailablePercent: 10 }).check()).toEqual({
      status: "fail",
      metadata: {
        availableBytes: "36864",
        totalBytes: "409600",
        availablePercent: 9,
        minAvailablePercent: 10,
      },
    });
  });
  it("fails on the Nth consecutive sample below budget and recovers on the next good one", async () => {
    const adapter = diskAdapter({ path: ".", minAvailableInodes: 51, failAfterConsecutive: 2 });
    vi.mocked(statfs).mockResolvedValue(stats);
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: {
        availableBytes: "40960",
        totalBytes: "409600",
        availablePercent: 10,
        availableInodes: "50",
        totalInodes: "1000",
        availableInodePercent: 5,
        minAvailableInodes: 51,
        failAfterConsecutive: 2,
      },
    });
    expect((await adapter.check()).status).toBe("fail");
    vi.mocked(statfs).mockResolvedValue({ ...stats, ffree: 51n });
    expect((await adapter.check()).status).toBe("ok");
    vi.mocked(statfs).mockResolvedValue(stats);
    expect((await adapter.check()).status).toBe("ok");
  });
  it("fails unreadable capacity at once under the option without counting it", async () => {
    const adapter = diskAdapter({ path: ".", minAvailableBytes: 40961, failAfterConsecutive: 2 });
    vi.mocked(statfs).mockRejectedValue(new Error("EIO"));
    expect((await adapter.check()).status).toBe("fail");
    expect((await adapter.check({ signal: AbortSignal.abort() })).status).toBe("fail");
    vi.mocked(statfs).mockResolvedValue(stats);
    expect((await adapter.check()).status).toBe("ok");
    vi.mocked(statfs).mockResolvedValue({ ...stats, blocks: 0n });
    expect((await adapter.check()).status).toBe("fail");
    vi.mocked(statfs).mockResolvedValue(stats);
    expect((await adapter.check()).status).toBe("fail");
  });
  it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid failAfterConsecutive %s like the byte count",
    (value) => {
      expect(() =>
        diskAdapter({ path: ".", minAvailableBytes: 1, failAfterConsecutive: value }),
      ).toThrow(new RangeError("failAfterConsecutive must be a finite positive safe integer"));
    },
  );
  it("does not accept failAfterConsecutive as a threshold", () => {
    expect(() => diskAdapter({ path: ".", failAfterConsecutive: 2 })).toThrow(
      new TypeError(
        "Specify minAvailableBytes, minAvailablePercent, minAvailableInodes, or minAvailableInodePercent",
      ),
    );
  });
  it("validates configuration eagerly", () => {
    for (const options of [
      { path: "", minAvailableBytes: 1 },
      { path: "." },
      { path: ".", minAvailableBytes: -1 },
      { path: ".", minAvailablePercent: 101 },
      { path: ".", minAvailablePercent: NaN },
    ]) {
      expect(() => diskAdapter(options)).toThrow();
    }
  });
  it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid inode count %s like the byte count",
    (value) => {
      expect(() => diskAdapter({ path: ".", minAvailableBytes: value })).toThrow(
        new RangeError("minAvailableBytes must be a finite positive safe integer"),
      );
      expect(() => diskAdapter({ path: ".", minAvailableInodes: value })).toThrow(
        new RangeError("minAvailableInodes must be a finite positive safe integer"),
      );
    },
  );
  it.each([0, -1, NaN, Infinity])(
    "rejects invalid inode percentage %s like the byte percentage",
    (value) => {
      expect(() => diskAdapter({ path: ".", minAvailablePercent: value })).toThrow(
        new RangeError("minAvailablePercent must be a finite positive number"),
      );
      expect(() => diskAdapter({ path: ".", minAvailableInodePercent: value })).toThrow(
        new RangeError("minAvailableInodePercent must be a finite positive number"),
      );
    },
  );
  it("rejects inode percentages above 100 and a check without any threshold", () => {
    expect(() => diskAdapter({ path: ".", minAvailablePercent: 100.5 })).toThrow(
      new RangeError("minAvailablePercent must be <= 100"),
    );
    expect(() => diskAdapter({ path: ".", minAvailableInodePercent: 100.5 })).toThrow(
      new RangeError("minAvailableInodePercent must be <= 100"),
    );
    expect(() => diskAdapter({ path: "." })).toThrow(TypeError);
    expect(() =>
      diskAdapter({
        path: ".",
        minAvailableInodes: undefined,
        minAvailableInodePercent: undefined,
      }),
    ).toThrow(TypeError);
  });
});

describe("event loop", () => {
  it("warms up, converts ns to ms, caches fixed windows, and disposes once", async () => {
    vi.useFakeTimers();
    const histogram = { count: 5, max: 20e6, enable: vi.fn(), disable: vi.fn(), reset: vi.fn() };
    vi.mocked(monitorEventLoopDelay).mockReturnValue(
      histogram as unknown as ReturnType<typeof monitorEventLoopDelay>,
    );
    const adapter = eventLoopAdapter({ maxDelayMs: 20, windowMs: 100, resolutionMs: 10 });
    expect((await adapter.check()).metadata?.warmingUp).toBe(true);
    expect((await adapter.check()).status).toBe("fail");
    await vi.advanceTimersByTimeAsync(100);
    const result = await adapter.check();
    expect(result.status).toBe("ok");
    expect(result.metadata).toMatchObject({
      delayMs: 20,
      observedWindowMs: 100,
      sampleCount: 5,
      warmingUp: false,
    });
    if (result.metadata) result.metadata.delayMs = -1;
    expect((await adapter.check()).metadata?.delayMs).toBe(20);
    expect(histogram.reset).toHaveBeenCalledTimes(1);
    histogram.max = 21e6;
    await vi.advanceTimersByTimeAsync(100);
    expect((await adapter.check()).status).toBe("fail");
    histogram.count = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect((await adapter.check()).metadata).not.toHaveProperty("delayMs");
    await adapter.dispose?.();
    await adapter.dispose?.();
    expect(histogram.disable).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect((await adapter.check()).status).toBe("fail");
  });
  it("fails on a single bad window by default, with unchanged metadata", async () => {
    vi.useFakeTimers();
    const histogram = { count: 5, max: 21e6, enable: vi.fn(), disable: vi.fn(), reset: vi.fn() };
    vi.mocked(monitorEventLoopDelay).mockReturnValue(
      histogram as unknown as ReturnType<typeof monitorEventLoopDelay>,
    );
    const adapter = eventLoopAdapter({ maxDelayMs: 20, windowMs: 100, resolutionMs: 10 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await adapter.check()).toEqual({
      status: "fail",
      metadata: {
        warmingUp: false,
        sampleCount: 5,
        delayMs: 21,
        maxDelayMs: 20,
        resolutionMs: 10,
        windowMs: 100,
        observedWindowMs: 100,
      },
    });
    await adapter.dispose?.();
  });
  it("fails on the Nth consecutive bad window and recovers on the next good window", async () => {
    vi.useFakeTimers();
    const histogram = { count: 5, max: 21e6, enable: vi.fn(), disable: vi.fn(), reset: vi.fn() };
    vi.mocked(monitorEventLoopDelay).mockReturnValue(
      histogram as unknown as ReturnType<typeof monitorEventLoopDelay>,
    );
    const adapter = eventLoopAdapter({
      maxDelayMs: 20,
      windowMs: 100,
      resolutionMs: 10,
      failAfterConsecutive: 3,
    });
    expect(await adapter.check()).toMatchObject({ status: "fail", metadata: { warmingUp: true } });
    await vi.advanceTimersByTimeAsync(100);
    expect(await adapter.check()).toEqual({
      status: "ok",
      metadata: {
        warmingUp: false,
        sampleCount: 5,
        delayMs: 21,
        maxDelayMs: 20,
        resolutionMs: 10,
        windowMs: 100,
        failAfterConsecutive: 3,
        observedWindowMs: 100,
      },
    });
    expect((await adapter.check()).status).toBe("ok");
    expect((await adapter.check()).status).toBe("ok");
    histogram.count = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect((await adapter.check()).status).toBe("ok");
    histogram.count = 5;
    await vi.advanceTimersByTimeAsync(100);
    expect((await adapter.check()).status).toBe("fail");
    histogram.max = 20e6;
    await vi.advanceTimersByTimeAsync(100);
    expect((await adapter.check()).status).toBe("ok");
    histogram.max = 21e6;
    await vi.advanceTimersByTimeAsync(100);
    expect((await adapter.check()).status).toBe("ok");
    await adapter.dispose?.();
  });
  it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid failAfterConsecutive %s before creating a monitor",
    (value) => {
      expect(() => eventLoopAdapter({ maxDelayMs: 20, failAfterConsecutive: value })).toThrow(
        new RangeError("failAfterConsecutive must be a finite positive safe integer"),
      );
      expect(monitorEventLoopDelay).not.toHaveBeenCalled();
    },
  );
  it("rejects invalid timer and threshold settings before creating a monitor", () => {
    for (const options of [
      { maxDelayMs: 0 },
      { maxDelayMs: Infinity },
      { maxDelayMs: 10, resolutionMs: 10 },
      { maxDelayMs: 9, resolutionMs: 10 },
      { maxDelayMs: 10, resolutionMs: 0 },
      { maxDelayMs: 10, windowMs: 10 },
      { maxDelayMs: 10, windowMs: 2 ** 32 },
    ]) {
      expect(() => eventLoopAdapter(options)).toThrow();
    }
    expect(monitorEventLoopDelay).not.toHaveBeenCalled();
  });
});
