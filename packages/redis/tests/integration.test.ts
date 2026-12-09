import { Redis } from "ioredis";
import { createClient } from "redis";
import { once } from "node:events";
import { describe, expect, it } from "vite-plus/test";
import {
  assertDisposed,
  closeTwice,
  delay,
  marker,
  readinessKit,
  refusedPort,
  serviceUrl,
  socketsTo,
  waitFor,
} from "../../../tools/shared/test-support/integration.ts";
import { ioredisAdapter } from "../src/ioredis.ts";
import { nodeRedisAdapter } from "../src/redis.ts";

const integration = process.env.HEALTHZKIT_INTEGRATION === "1";
const redisOptions = {
  lazyConnect: true,
  retryStrategy: () => null,
  maxRetriesPerRequest: 0,
  connectTimeout: 1_000,
};

function namedClients(list: string, name: string): number {
  return list.split("\n").filter((line) => new RegExp(`(?:^| )name=${name}(?: |$)`).test(line))
    .length;
}

async function clientNames(observer: Redis, name: string): Promise<number> {
  return namedClients(String(await observer.call("CLIENT", "LIST")), name);
}

describe.skipIf(!integration)("ioredis real-service integration", () => {
  it("reuses the caller's connection and leaves it open after kit close", async () => {
    const client = new Redis(serviceUrl("REDIS"), redisOptions);
    client.on("error", () => {}); // The adapter reports command/connect failures as check results.
    const adapter = ioredisAdapter({ client });
    const kit = readinessKit(adapter);
    try {
      let connectionId: unknown;
      for (let index = 0; index < 10; index++) {
        expect((await adapter.check()).status).toBe("ok");
        expect(client.status).toBe("ready");
        const currentId = await client.call("CLIENT", "ID");
        connectionId ??= currentId;
        expect(currentId).toBe(connectionId);
      }
      const failing = ioredisAdapter({ client, command: "HEALTHZKIT_UNKNOWN_COMMAND" });
      expect((await failing.check()).status).toBe("fail");
      expect(client.status).toBe("ready");
      expect((await adapter.check()).status).toBe("ok");
      await closeTwice(kit);
      expect(client.status).toBe("ready");
      expect(await client.ping()).toBe("PONG");
      assertDisposed(await adapter.check());
      expect(await client.ping()).toBe("PONG");
    } finally {
      await kit.close();
      if (client.status !== "end") {
        const ended = once(client, "end");
        client.disconnect();
        await ended;
      }
    }
    expect(client.status).toBe("end");
  }, 15_000);

  it("leaves an owned connection ready after a command error and disconnects it on kit close", async () => {
    const name = marker("hz-redis-owned");
    const failureName = marker("hz-redis-fail");
    const observer = new Redis(serviceUrl("REDIS"), {
      ...redisOptions,
      connectionName: marker("hz-redis-observer"),
    });
    observer.on("error", () => {});
    const limits = {
      connectTimeout: 1_000,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    };
    const adapter = ioredisAdapter({
      connectionString: serviceUrl("REDIS"),
      redisOptions: { ...limits, connectionName: name },
    });
    const failing = ioredisAdapter({
      connectionString: serviceUrl("REDIS"),
      redisOptions: { ...limits, connectionName: failureName },
      command: "HEALTHZKIT_UNKNOWN_COMMAND",
    });
    const kit = readinessKit(adapter);
    const failureKit = readinessKit(failing);
    try {
      expect((await adapter.check()).status).toBe("ok");
      expect((await adapter.check()).status).toBe("ok");
      expect(await clientNames(observer, name)).toBe(1);

      const firstFailure = await failing.check();
      const secondFailure = await failing.check();
      expect(firstFailure.error).toMatchObject({
        message: expect.stringMatching(/unknown command/i),
      });
      expect(secondFailure.error).toMatchObject({
        message: expect.stringMatching(/unknown command/i),
      });
      expect(await clientNames(observer, failureName)).toBe(1);

      await closeTwice(kit);
      await closeTwice(failureKit);
      await waitFor(async () => (await clientNames(observer, name)) === 0);
      await waitFor(async () => (await clientNames(observer, failureName)) === 0);
      assertDisposed(await adapter.check());
      assertDisposed(await failing.check());
      expect(await clientNames(observer, name)).toBe(0);
      expect(await clientNames(observer, failureName)).toBe(0);
    } finally {
      await kit.close();
      await failureKit.close();
      if (observer.status !== "end") observer.disconnect();
    }
  }, 15_000);

  it("reports an unavailable service without reconnecting a supplied client", async () => {
    const port = await refusedPort();
    const client = new Redis(`redis://127.0.0.1:${port}`, redisOptions);
    client.on("error", () => {});
    const adapter = ioredisAdapter({ client });
    const kit = readinessKit(adapter);
    try {
      for (let index = 0; index < 3; index++) {
        const result = await adapter.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
        expect(client.status).toBe("end");
      }
      await closeTwice(kit);
      expect(client.status).toBe("end");
      assertDisposed(await adapter.check());
      expect(socketsTo(port)).toBe(0);
    } finally {
      await kit.close();
      client.disconnect();
    }
  }, 15_000);

  it("stops an owned client from reconnecting after a refused connection", async () => {
    const port = await refusedPort();
    let retries = 0;
    const adapter = ioredisAdapter({
      connectionString: `redis://127.0.0.1:${port}`,
      redisOptions: {
        connectTimeout: 1_000,
        maxRetriesPerRequest: 0,
        // Finite retries so a missed disconnect cannot spin until the process ceiling.
        retryStrategy: () => {
          retries += 1;
          return retries < 20 ? 100 : null;
        },
      },
    });
    const kit = readinessKit(adapter);
    try {
      expect((await adapter.check()).status).toBe("fail");
      await delay(250);
      expect(retries).toBeGreaterThan(0);
      await closeTwice(kit);
      await delay(50);
      const settled = retries;
      await delay(400);
      expect(retries).toBe(settled);
      assertDisposed(await adapter.check());
      expect(socketsTo(port)).toBe(0);
    } finally {
      await kit.close();
    }
  }, 15_000);
});

const nodeRedisLimits = {
  disableOfflineQueue: true,
  socket: {
    connectTimeout: 1_000,
    reconnectStrategy: false as const,
  },
};

describe.skipIf(!integration)("node-redis real-service integration", () => {
  it("reuses the caller's connection and leaves it open after kit close", async () => {
    const client = createClient({ url: serviceUrl("REDIS"), ...nodeRedisLimits });
    client.on("error", () => {});
    const adapter = nodeRedisAdapter({ client });
    const kit = readinessKit(adapter);
    try {
      let connectionId: unknown;
      for (let index = 0; index < 10; index++) {
        expect((await adapter.check()).status).toBe("ok");
        expect(client.isReady).toBe(true);
        const currentId = await client.sendCommand(["CLIENT", "ID"]);
        connectionId ??= currentId;
        expect(currentId).toBe(connectionId);
      }
      const failing = nodeRedisAdapter({ client, command: "HEALTHZKIT_UNKNOWN_COMMAND" });
      const failure = await failing.check();
      expect(failure.status).toBe("fail");
      expect(failure.error).toMatchObject({ message: expect.stringMatching(/unknown command/i) });
      expect(client.isReady).toBe(true);
      expect((await adapter.check()).status).toBe("ok");
      await closeTwice(kit);
      expect(client.isReady).toBe(true);
      expect(await client.ping()).toBe("PONG");
      assertDisposed(await adapter.check());
      expect(await client.ping()).toBe("PONG");
    } finally {
      await kit.close();
      if (client.isOpen) await client.disconnect();
    }
  }, 15_000);

  it("leaves an owned connection ready after a command error and quits it on kit close", async () => {
    const name = marker("hz-nredis-owned");
    const failureName = marker("hz-nredis-fail");
    const observer = new Redis(serviceUrl("REDIS"), {
      ...redisOptions,
      connectionName: marker("hz-nredis-observer"),
    });
    observer.on("error", () => {});
    const limits = {
      ...nodeRedisLimits,
    };
    const adapter = nodeRedisAdapter({
      connectionString: serviceUrl("REDIS"),
      redisOptions: { ...limits, name },
    });
    const failing = nodeRedisAdapter({
      connectionString: serviceUrl("REDIS"),
      redisOptions: { ...limits, name: failureName },
      command: "HEALTHZKIT_UNKNOWN_COMMAND",
    });
    const kit = readinessKit(adapter);
    const failureKit = readinessKit(failing);
    try {
      expect((await adapter.check()).status).toBe("ok");
      expect((await adapter.check()).status).toBe("ok");
      expect(await clientNames(observer, name)).toBe(1);

      const firstFailure = await failing.check();
      const secondFailure = await failing.check();
      expect(firstFailure.error).toMatchObject({
        message: expect.stringMatching(/unknown command/i),
      });
      expect(secondFailure.error).toMatchObject({
        message: expect.stringMatching(/unknown command/i),
      });
      expect(await clientNames(observer, failureName)).toBe(1);

      await closeTwice(kit);
      await closeTwice(failureKit);
      await waitFor(async () => (await clientNames(observer, name)) === 0);
      await waitFor(async () => (await clientNames(observer, failureName)) === 0);
      assertDisposed(await adapter.check());
      assertDisposed(await failing.check());
      expect(await clientNames(observer, name)).toBe(0);
      expect(await clientNames(observer, failureName)).toBe(0);
    } finally {
      await kit.close();
      await failureKit.close();
      if (observer.status !== "end") observer.disconnect();
    }
  }, 15_000);

  it("reports an unavailable service without reconnecting a supplied client", async () => {
    const port = await refusedPort();
    const client = createClient({ url: `redis://127.0.0.1:${port}`, ...nodeRedisLimits });
    client.on("error", () => {});
    const adapter = nodeRedisAdapter({ client });
    const kit = readinessKit(adapter);
    try {
      for (let index = 0; index < 3; index++) {
        const result = await adapter.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
        expect(client.isReady).toBe(false);
      }
      await closeTwice(kit);
      expect(client.isOpen).toBe(false);
      assertDisposed(await adapter.check());
      expect(socketsTo(port)).toBe(0);
    } finally {
      await kit.close();
      if (client.isOpen) client.destroy();
    }
  }, 15_000);

  it("stops an owned client from reconnecting after a refused connection", async () => {
    const port = await refusedPort();
    let retries = 0;
    const adapter = nodeRedisAdapter({
      connectionString: `redis://127.0.0.1:${port}`,
      redisOptions: {
        disableOfflineQueue: true,
        socket: {
          connectTimeout: 1_000,
          reconnectStrategy: () => {
            retries += 1;
            return retries < 20 ? 100 : false;
          },
        },
      },
    });
    const kit = readinessKit(adapter);
    try {
      const checking = adapter.check();
      await waitFor(() => retries > 0, 3_000);
      const started = Date.now();
      await closeTwice(kit);
      // The strategy would keep retrying for about two seconds. Close has to
      // win during the current attempt instead of waiting that out.
      expect(Date.now() - started).toBeLessThan(1_000);
      const settled = retries;
      await delay(400);
      expect(retries).toBe(settled);
      expect((await checking).status).toBe("fail");
      assertDisposed(await adapter.check());
      expect(socketsTo(port)).toBe(0);
    } finally {
      await kit.close();
    }
  }, 15_000);
});
