import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { postgresJsAdapter } from "../src/postgres.ts";

afterEach(() => {
  vi.doUnmock("postgres");
  vi.resetModules();
});

describe("postgresJsAdapter disposal", () => {
  function fixture(unsafe = vi.fn().mockResolvedValue([])) {
    const client = { unsafe };
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const resource = { ...client, end: cleanup };
    const construct = vi.fn(function () {
      return resource;
    });
    vi.doMock("postgres", () => ({ default: construct }));
    return { resource, cleanup, construct };
  }

  test("disposes one lazily owned resource after concurrent checks, exactly once", async () => {
    const { cleanup, construct } = fixture();
    const adapter = postgresJsAdapter({ connectionString: "postgres://localhost/db" });
    const results = await Promise.all([adapter.check(), adapter.check()]);
    expect(results.map((result) => result.status)).toEqual(["ok", "ok"]);
    const closing = adapter.dispose!();
    expect(adapter.dispose!()).toBe(closing);
    await closing;
    await adapter.dispose!();
    expect(construct).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    expect((await adapter.check()).status).toBe("fail");
  });

  test("never cleans up a supplied resource", async () => {
    const { resource, cleanup, construct } = fixture();
    const adapter = postgresJsAdapter({ client: resource } as never);
    expect((await adapter.check()).status).toBe("ok");
    await adapter.dispose!();
    expect(construct).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  test("forwards the check signal to a supported query on an owned client", async () => {
    const signal = new AbortController().signal;
    const attachSignal = vi.fn();
    const query = Object.assign(Promise.resolve([]), { signal: attachSignal });
    fixture(vi.fn().mockReturnValue(query));
    const adapter = postgresJsAdapter({ connectionString: "postgres://localhost/db" });
    try {
      expect((await adapter.check({ signal })).status).toBe("ok");
      expect(attachSignal).toHaveBeenCalledExactlyOnceWith(signal);
    } finally {
      await adapter.dispose!();
    }
  });

  test("uses the normal query path on an owned client without signal support", async () => {
    const signal = new AbortController().signal;
    const { resource } = fixture();
    const adapter = postgresJsAdapter({ connectionString: "postgres://localhost/db" });
    try {
      expect((await adapter.check({ signal })).status).toBe("ok");
      expect(resource.unsafe).toHaveBeenCalledExactlyOnceWith("SELECT 1");
    } finally {
      await adapter.dispose!();
    }
  });

  test("does not attach cancellation to a supplied client's query", async () => {
    const signal = new AbortController().signal;
    const attachSignal = vi.fn();
    const query = Object.assign(Promise.resolve([]), { signal: attachSignal });
    const { resource } = fixture(vi.fn().mockReturnValue(query));
    const adapter = postgresJsAdapter({ client: resource } as never);
    expect((await adapter.check({ signal })).status).toBe("ok");
    expect(attachSignal).not.toHaveBeenCalled();
  });

  test("does not initialize an unused resource during disposal", async () => {
    const { cleanup, construct } = fixture();
    await postgresJsAdapter({ connectionString: "postgres://localhost/db" }).dispose!();
    expect(construct).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });
});
