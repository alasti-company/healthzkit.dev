import amqplib from "amqplib";
import { AmqpConnectionManagerClass } from "amqp-connection-manager";
import { describe, expect, it } from "vite-plus/test";
import {
  assertDisposed,
  capturePort,
  closeTwice,
  delay,
  expectNoReconnect,
  readinessKit,
  refusedPort,
  servicePort,
  serviceUrl,
  settledSockets,
  socketsTo,
  waitFor,
} from "../../../tools/shared/test-support/integration.ts";
import { amqplibAdapter } from "../src/amqplib.ts";
import { amqpConnectionManagerAdapter } from "../src/amqp-connection-manager.ts";

async function waitUntilOk(check: () => Promise<{ status: string }>, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  let status = "fail";
  while (Date.now() <= deadline) {
    status = (await check()).status;
    if (status === "ok") return;
    await delay(50);
  }
  throw new Error(`adapter did not become ok (last status ${status})`);
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "RabbitMQ real-service integration",
  () => {
    it("releases channels, leaves a supplied connection open, and reports caller close", async () => {
      // One application channel: a leaked channel makes the next probe fail.
      const url = new URL(serviceUrl("RABBITMQ"));
      url.searchParams.set("channelMax", "1");
      const connection = await amqplib.connect(url.toString(), { timeout: 1_000 });
      const adapter = amqplibAdapter({ connection });
      let fail = false;
      const closing = amqplibAdapter({
        connection,
        metadata: async () => {
          if (fail) throw new Error("healthzkit metadata failed");
          return {};
        },
      });
      const kit = readinessKit(closing);
      try {
        for (let index = 0; index < 5; index++) {
          expect((await adapter.check()).status).toBe("ok");
        }
        fail = true;
        expect((await closing.check()).status).toBe("fail");
        fail = false;
        expect((await adapter.check()).status).toBe("ok");
        await closeTwice(kit);
        assertDisposed(await closing.check());
        const channel = await connection.createChannel();
        try {
          await channel.assertQueue("", { exclusive: true, autoDelete: true });
        } finally {
          await channel.close();
        }
      } finally {
        await kit.close();
        await connection.close();
      }
      const result = await adapter.check();
      expect(result.status).toBe("fail");
      expect(result.error).toBeTruthy();
    }, 15_000);

    it("closes an owned connection on kit close and releases its channels", async () => {
      const port = servicePort("RABBITMQ");
      const baseline = await settledSockets(port);
      const url = new URL(serviceUrl("RABBITMQ"));
      url.searchParams.set("channelMax", "1");
      let fail = false;
      const adapter = amqplibAdapter({
        url: url.toString(),
        socketOptions: { timeout: 1_000 },
        metadata: async () => {
          if (fail) throw new Error("healthzkit metadata failed");
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        expect((await adapter.check()).status).toBe("ok");
        expect((await adapter.check()).status).toBe("ok");
        expect(socketsTo(port)).toBeGreaterThan(baseline);
        fail = true;
        expect((await adapter.check()).status).toBe("fail");
        fail = false;
        expect((await adapter.check()).status).toBe("ok");
        expect(socketsTo(port)).toBeGreaterThan(baseline);
        await closeTwice(kit);
        await waitFor(() => socketsTo(port) === baseline);
        assertDisposed(await adapter.check());
        expect(socketsTo(port)).toBe(baseline);
      } finally {
        await kit.close();
      }
    }, 15_000);

    it("keeps a caller-owned manager usable after kit close and reports its disconnection", async () => {
      const connection = new AmqpConnectionManagerClass([serviceUrl("RABBITMQ")], {
        connectionOptions: { timeout: 1_000 },
        reconnectTimeInSeconds: 1,
      });
      const adapter = amqpConnectionManagerAdapter({ connection });
      const kit = readinessKit(amqpConnectionManagerAdapter({ connection }));
      try {
        await connection.connect({ timeout: 2_000 });
        for (let index = 0; index < 5; index++) {
          expect((await adapter.check()).status).toBe("ok");
        }
        await closeTwice(kit);
        const channel = connection.createChannel();
        try {
          await channel.waitForConnect();
          expect(connection.isConnected()).toBe(true);
        } finally {
          await channel.close();
        }
      } finally {
        await kit.close();
        await connection.close();
      }
      expect((await adapter.check()).status).toBe("fail");
    }, 15_000);

    it("closes an owned manager on kit close and keeps it across a failed probe", async () => {
      const port = servicePort("RABBITMQ");
      const baseline = await settledSockets(port);
      let fail = false;
      const adapter = amqpConnectionManagerAdapter({
        urls: [serviceUrl("RABBITMQ")],
        connectionOptions: {
          connectionOptions: { timeout: 1_000 },
          reconnectTimeInSeconds: 1,
        },
        metadata: async () => {
          if (fail) throw new Error("healthzkit metadata failed");
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        await waitUntilOk(() => adapter.check());
        expect(socketsTo(port)).toBeGreaterThan(baseline);
        fail = true;
        expect((await adapter.check()).status).toBe("fail");
        expect(socketsTo(port)).toBeGreaterThan(baseline);
        fail = false;
        expect((await adapter.check()).status).toBe("ok");
        await closeTwice(kit);
        await waitFor(() => socketsTo(port) === baseline, 2_000);
        assertDisposed(await adapter.check());
      } finally {
        await kit.close();
      }
    }, 15_000);

    it("does not keep an amqplib connection when a refused handshake fails", async () => {
      const port = await refusedPort();
      const adapter = amqplibAdapter({
        url: `amqp://127.0.0.1:${port}`,
        socketOptions: { timeout: 1_000 },
      });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 3; index++) {
          const result = await adapter.check();
          expect(result.status).toBe("fail");
          expect(result.error).toBeTruthy();
          expect(socketsTo(port)).toBe(0);
        }
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect(socketsTo(port)).toBe(0);
        await expectNoReconnect(port, 400);
      } finally {
        await kit.close();
      }
    }, 15_000);

    it("leaves a supplied manager reconnecting and stops an owned manager", async () => {
      const suppliedPort = await refusedPort();
      const suppliedCapture = await capturePort(suppliedPort);
      const suppliedConnection = new AmqpConnectionManagerClass(
        [`amqp://127.0.0.1:${suppliedPort}`],
        { connectionOptions: { timeout: 1_000 }, reconnectTimeInSeconds: 1 },
      );
      const suppliedKit = readinessKit(
        amqpConnectionManagerAdapter({ connection: suppliedConnection }),
      );
      try {
        await expect(suppliedConnection.connect({ timeout: 1_000 })).rejects.toThrow();
        const beforeClose = suppliedCapture.accepted();
        await closeTwice(suppliedKit);
        await delay(1_200);
        expect(suppliedCapture.accepted()).toBeGreaterThan(beforeClose);
      } finally {
        await suppliedKit.close();
        await suppliedConnection.close();
        await suppliedCapture.close();
      }

      const ownedPort = await refusedPort();
      const ownedCapture = await capturePort(ownedPort);
      const owned = amqpConnectionManagerAdapter({
        urls: [`amqp://127.0.0.1:${ownedPort}`],
        connectionOptions: {
          connectionOptions: { timeout: 1_000 },
          reconnectTimeInSeconds: 1,
        },
      });
      const ownedKit = readinessKit(owned);
      try {
        expect((await owned.check()).status).toBe("fail");
        await waitFor(() => ownedCapture.accepted() > 0, 2_000);
        await closeTwice(ownedKit);
        await delay(100);
        const settled = ownedCapture.accepted();
        await delay(1_500);
        expect(ownedCapture.accepted()).toBe(settled);
        assertDisposed(await owned.check());
      } finally {
        await ownedKit.close();
        await ownedCapture.close();
      }
    }, 15_000);
  },
);
