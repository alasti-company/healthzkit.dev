import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { nodeRedisAdapter } from "../src/redis.ts";

afterEach(() => {
  vi.doUnmock("redis");
  vi.resetModules();
});

describe("nodeRedisAdapter disposal", () => {
  function fixture() {
    const client = {
      isOpen: true,
      isReady: true,
      connect: vi.fn().mockResolvedValue(undefined),
      sendCommand: vi.fn().mockResolvedValue("PONG"),
    };
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const destroy = vi.fn();
    const resource = { ...client, quit: cleanup, destroy, on: vi.fn() };
    const construct = vi.fn(function () {
      return resource;
    });
    vi.doMock("redis", () => ({ createClient: construct }));
    return { resource, cleanup, destroy, construct };
  }

  test("disposes one lazily owned resource after concurrent checks, exactly once", async () => {
    const { cleanup, construct } = fixture();
    const adapter = nodeRedisAdapter({ connectionString: "redis://localhost" });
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

  test("destroys an owned client that never became ready", async () => {
    const { resource, cleanup, destroy, construct } = fixture();
    resource.isReady = false;
    const adapter = nodeRedisAdapter({ connectionString: "redis://127.0.0.1:1" });
    expect((await adapter.check()).status).toBe("ok");
    await adapter.dispose!();
    await adapter.dispose!();
    expect(cleanup).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledOnce();
    expect(construct).toHaveBeenCalledOnce();
    expect((await adapter.check()).status).toBe("fail");
  });

  test("rechecks isOpen and shares reconnection after the owned client closes", async () => {
    const { resource, construct } = fixture();
    resource.connect.mockImplementation(async () => {
      resource.isOpen = true;
    });
    resource.sendCommand.mockImplementation(async () => {
      if (!resource.isOpen) throw new Error("client closed");
      return "PONG";
    });
    const adapter = nodeRedisAdapter({ connectionString: "redis://localhost" });
    expect((await adapter.check()).status).toBe("ok");
    resource.isOpen = false;
    expect((await Promise.all([adapter.check(), adapter.check()])).map((r) => r.status)).toEqual([
      "ok",
      "ok",
    ]);
    expect(resource.connect).toHaveBeenCalledOnce();
    expect(construct).toHaveBeenCalledOnce();
    await adapter.dispose!();
    resource.isOpen = false;
    expect((await adapter.check()).status).toBe("fail");
    expect(resource.connect).toHaveBeenCalledOnce();
  });

  test("never cleans up a supplied resource", async () => {
    const { resource, cleanup, construct } = fixture();
    const adapter = nodeRedisAdapter({ client: resource } as never);
    expect((await adapter.check()).status).toBe("ok");
    await adapter.dispose!();
    expect(construct).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  test("does not initialize an unused resource during disposal", async () => {
    const { cleanup, construct } = fixture();
    await nodeRedisAdapter({ connectionString: "redis://localhost" }).dispose!();
    expect(construct).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  test("stops a connect that is still pending", async () => {
    const { resource, cleanup, destroy } = fixture();
    resource.isOpen = false;
    resource.isReady = false;
    let rejectConnect: (error: Error) => void = () => {};
    resource.connect.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectConnect = reject;
        }),
    );
    destroy.mockImplementation(() => {
      rejectConnect(new Error("The client is closed"));
    });
    const adapter = nodeRedisAdapter({ connectionString: "redis://127.0.0.1:1" });
    const checking = adapter.check();
    await vi.waitFor(() => {
      expect(resource.connect).toHaveBeenCalledOnce();
    });
    await adapter.dispose!();
    await expect(checking).resolves.toMatchObject({ status: "fail" });
    expect(destroy).toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect((await adapter.check()).status).toBe("fail");
  });

  test("disconnects a Redis 4 client that has no destroy", async () => {
    const { resource, cleanup, destroy } = fixture();
    resource.isReady = false;
    const disconnect = vi.fn();
    Object.assign(resource, { disconnect });
    Reflect.deleteProperty(resource, "destroy");
    const adapter = nodeRedisAdapter({ connectionString: "redis://127.0.0.1:1" });
    expect((await adapter.check()).status).toBe("ok");
    await adapter.dispose!();
    expect(cleanup).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  test("waits for a Redis 4 disconnect and keeps its rejection inside close", async () => {
    const { resource, cleanup, destroy } = fixture();
    resource.isReady = false;
    let rejectDisconnect: (error: Error) => void = () => {};
    const disconnect = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDisconnect = reject;
        }),
    );
    Object.assign(resource, { disconnect });
    Reflect.deleteProperty(resource, "destroy");
    const adapter = nodeRedisAdapter({ connectionString: "redis://127.0.0.1:1" });
    expect((await adapter.check()).status).toBe("ok");
    let settled = false;
    const closing = adapter.dispose!()!.then(() => {
      settled = true;
    });
    await vi.waitFor(() => {
      expect(disconnect).toHaveBeenCalledOnce();
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    rejectDisconnect(new Error("The client is closed"));
    await closing;
    expect(settled).toBe(true);
    expect(cleanup).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  test("waits for a disconnect started while connect is still pending", async () => {
    const { resource, destroy } = fixture();
    resource.isOpen = false;
    resource.isReady = false;
    Reflect.deleteProperty(resource, "destroy");
    let rejectConnect: (error: Error) => void = () => {};
    let releaseDisconnect: () => void = () => {};
    resource.connect.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectConnect = reject;
        }),
    );
    const disconnect = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          rejectConnect(new Error("The client is closed"));
          releaseDisconnect = resolve;
        }),
    );
    Object.assign(resource, { disconnect });
    const adapter = nodeRedisAdapter({ connectionString: "redis://127.0.0.1:1" });
    const checking = adapter.check();
    await vi.waitFor(() => {
      expect(resource.connect).toHaveBeenCalledOnce();
    });
    let settled = false;
    const closing = adapter.dispose!()!.then(() => {
      settled = true;
    });
    await vi.waitFor(() => {
      expect(disconnect).toHaveBeenCalledOnce();
    });
    await expect(checking).resolves.toMatchObject({ status: "fail" });
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseDisconnect();
    await closing;
    expect(destroy).not.toHaveBeenCalled();
    expect((await adapter.check()).status).toBe("fail");
  });
});
