import { Redis } from "iovalkey";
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
import { iovalkeyAdapter } from "../src/iovalkey.ts";

const integration = process.env.HEALTHZKIT_INTEGRATION === "1";
const valkeyOptions = {
  lazyConnect: true,
  retryStrategy: () => null,
  maxRetriesPerRequest: 0,
  connectTimeout: 1_000,
  commandTimeout: 1_000,
};

function namedClients(list: string, name: string): number {
  return list.split("\n").filter((line) => new RegExp(`(?:^| )name=${name}(?: |$)`).test(line))
    .length;
}

async function clientNames(observer: Redis, name: string): Promise<number> {
  return namedClients(String(await observer.call("CLIENT", "LIST")), name);
}

describe.skipIf(!integration)("iovalkey real-service integration", () => {
  it("reuses the caller's connection and leaves it open after kit close", async () => {
    const client = new Redis(serviceUrl("VALKEY"), valkeyOptions);
    client.on("error", () => {});
    const adapter = iovalkeyAdapter({ client });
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
      const failing = iovalkeyAdapter({ client, command: "HEALTHZKIT_UNKNOWN_COMMAND" });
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
    const name = marker("hz-iovalkey-owned");
    const failureName = marker("hz-iovalkey-fail");
    const observer = new Redis(serviceUrl("VALKEY"), {
      ...valkeyOptions,
      connectionName: marker("hz-iovalkey-observer"),
    });
    observer.on("error", () => {});
    const limits = {
      connectTimeout: 1_000,
      commandTimeout: 1_000,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    };
    const adapter = iovalkeyAdapter({
      connectionString: serviceUrl("VALKEY"),
      options: { ...limits, connectionName: name },
    });
    const failing = iovalkeyAdapter({
      connectionString: serviceUrl("VALKEY"),
      options: { ...limits, connectionName: failureName },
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
    const client = new Redis(`redis://127.0.0.1:${port}`, valkeyOptions);
    client.on("error", () => {});
    const adapter = iovalkeyAdapter({ client });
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
    const adapter = iovalkeyAdapter({
      connectionString: `redis://127.0.0.1:${port}`,
      options: {
        connectTimeout: 1_000,
        commandTimeout: 1_000,
        maxRetriesPerRequest: 0,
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
