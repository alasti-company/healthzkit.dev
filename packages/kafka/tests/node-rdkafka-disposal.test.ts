import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { nodeRdKafkaAdapter } from "../src/node-rdkafka.ts";

afterEach(() => {
  vi.doUnmock("node-rdkafka");
  vi.resetModules();
});

describe("nodeRdKafkaAdapter disposal", () => {
  function fixture() {
    const client = {
      isConnected: () => true,
      getMetadata: (_options: unknown, done: (error: undefined) => void) => done(undefined),
    };
    const cleanup = vi.fn((done?: (error: null) => void) => {
      done?.(null);
    });
    const resource = { ...client, disconnect: cleanup };
    const construct = vi.fn(function () {
      return resource;
    });
    vi.doMock("node-rdkafka", () => ({ default: { Producer: construct } }));
    return { resource, cleanup, construct };
  }

  test("disposes one lazily owned resource after concurrent checks, exactly once", async () => {
    const { cleanup, construct } = fixture();
    const adapter = nodeRdKafkaAdapter({ config: { "metadata.broker.list": "localhost:9092" } });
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
    const adapter = nodeRdKafkaAdapter({ client: resource } as never);
    expect((await adapter.check()).status).toBe("ok");
    await adapter.dispose!();
    expect(construct).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  test("does not initialize an unused resource during disposal", async () => {
    const { cleanup, construct } = fixture();
    await nodeRdKafkaAdapter({ config: { "metadata.broker.list": "localhost:9092" } }).dispose!();
    expect(construct).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  test("skips cleanup when the owned producer never connected", async () => {
    let connected = false;
    const disconnect = vi.fn(() => {
      if (!connected) throw new Error("Producer not connected");
    });
    const resource = {
      isConnected: () => connected,
      connect: vi.fn((_options: unknown, done: (error: Error) => void) =>
        done(new Error("Broker transport failure")),
      ),
      getMetadata: vi.fn(),
      disconnect,
    };
    const Producer = vi.fn(function () {
      return resource;
    });
    vi.doMock("node-rdkafka", () => ({ default: { Producer } }));
    const adapter = nodeRdKafkaAdapter({ config: { "metadata.broker.list": "127.0.0.1:1" } });
    expect(await adapter.check()).toMatchObject({
      status: "fail",
      error: new Error("Broker transport failure"),
    });
    expect(resource.connect).toHaveBeenCalledOnce();
    await expect(adapter.dispose!()).resolves.toBeUndefined();
    expect(disconnect).not.toHaveBeenCalled();
    expect(resource.getMetadata).not.toHaveBeenCalled();
  });

  test("bounds owned connects and shares one connect across concurrent checks", async () => {
    let connected = false;
    let finishConnect!: (error?: Error) => void;
    const connect = vi.fn((_options: unknown, done: (error?: Error) => void) => {
      finishConnect = (error) => {
        connected = !error;
        done(error);
      };
    });
    const getMetadata = vi.fn((_options: unknown, done: (error: undefined) => void) =>
      done(undefined),
    );
    const resource = { isConnected: () => connected, connect, getMetadata, disconnect: vi.fn() };
    const Producer = vi.fn(function () {
      return resource;
    });
    vi.doMock("node-rdkafka", () => ({ default: { Producer } }));
    const adapter = nodeRdKafkaAdapter({ config: { "metadata.broker.list": "127.0.0.1:1" } });

    const refused = [adapter.check(), adapter.check()];
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    finishConnect(new Error("Local: Broker transport failure"));
    expect((await Promise.all(refused)).map((result) => result.status)).toEqual(["fail", "fail"]);

    const recovered = adapter.check();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    finishConnect();
    expect((await recovered).status).toBe("ok");
    for (const [options] of [...connect.mock.calls, ...getMetadata.mock.calls]) {
      expect(options).toEqual({ timeout: 5_000 });
    }
  });

  test("leaves a supplied client's connect on driver defaults", async () => {
    const connect = vi.fn((_options: unknown, done: (error: undefined) => void) => done(undefined));
    const getMetadata = vi.fn((_options: unknown, done: (error: undefined) => void) =>
      done(undefined),
    );
    const client = { isConnected: () => false, connect, getMetadata, disconnect: vi.fn() };
    const adapter = nodeRdKafkaAdapter({ client } as never);
    expect((await adapter.check()).status).toBe("ok");
    expect(connect).toHaveBeenCalledWith({}, expect.any(Function));
    expect(getMetadata).toHaveBeenCalledWith({}, expect.any(Function));
  });

  test("settles an owned check on abort and disconnects a connect that finishes later", async () => {
    let connected = false;
    let finishConnect!: (error?: Error) => void;
    const connect = vi.fn((_options: unknown, done: (error?: Error) => void) => {
      finishConnect = (error) => {
        connected = !error;
        done(error);
      };
    });
    const disconnect = vi.fn((done: (error: null) => void) => {
      connected = false;
      done(null);
    });
    const resource = { isConnected: () => connected, connect, getMetadata: vi.fn(), disconnect };
    const Producer = vi.fn(function () {
      return resource;
    });
    vi.doMock("node-rdkafka", () => ({ default: { Producer } }));
    const adapter = nodeRdKafkaAdapter({ config: { "metadata.broker.list": "127.0.0.1:1" } });
    const controller = new AbortController();
    const reason = new Error("Check timed out");

    const checking = adapter.check({ signal: controller.signal });
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    controller.abort(reason);
    expect(await checking).toEqual({ status: "fail", error: reason });

    let disposed = false;
    const disposing = Promise.resolve(adapter.dispose!()).then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(disposed).toBe(false);
    finishConnect();
    await disposing;
    expect(disconnect).toHaveBeenCalledOnce();
    expect(resource.getMetadata).not.toHaveBeenCalled();
  });

  test("does not construct an owned producer for an already aborted check", async () => {
    const { construct } = fixture();
    const controller = new AbortController();
    controller.abort(new Error("closing"));
    const adapter = nodeRdKafkaAdapter({ config: { "metadata.broker.list": "localhost:9092" } });
    expect(await adapter.check({ signal: controller.signal })).toMatchObject({
      status: "fail",
      error: new Error("closing"),
    });
    expect(construct).not.toHaveBeenCalled();
  });

  test("leaves a supplied client's check unaffected by the signal", async () => {
    const { resource } = fixture();
    const controller = new AbortController();
    controller.abort(new Error("closing"));
    const adapter = nodeRdKafkaAdapter({ client: resource } as never);
    expect((await adapter.check({ signal: controller.signal })).status).toBe("ok");
  });

  test("settles an owned metadata request on abort and disconnects only after it ends", async () => {
    let finishMetadata!: () => void;
    const getMetadata = vi.fn((_options: unknown, done: (error: undefined) => void) => {
      finishMetadata = () => done(undefined);
    });
    const disconnect = vi.fn((done: (error: null) => void) => done(null));
    const resource = { isConnected: () => true, connect: vi.fn(), getMetadata, disconnect };
    const Producer = vi.fn(function () {
      return resource;
    });
    vi.doMock("node-rdkafka", () => ({ default: { Producer } }));
    const adapter = nodeRdKafkaAdapter({ config: { "metadata.broker.list": "localhost:9092" } });
    const controller = new AbortController();
    const reason = new Error("Check timed out");

    const checking = adapter.check({ signal: controller.signal });
    await vi.waitFor(() => expect(getMetadata).toHaveBeenCalledOnce());
    controller.abort(reason);
    expect(await checking).toEqual({ status: "fail", error: reason });

    const disposing = Promise.resolve(adapter.dispose!());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(disconnect).not.toHaveBeenCalled();
    finishMetadata();
    await disposing;
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
