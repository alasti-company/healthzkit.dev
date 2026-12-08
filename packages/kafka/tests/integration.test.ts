import { Kafka, logLevel, type KafkaConfig } from "kafkajs";
import { describe, expect, it } from "vite-plus/test";
import {
  assertDisposed,
  closeTwice,
  expectNoReconnect,
  readinessKit,
  refusedPort,
  servicePort,
  serviceUrl,
  socketsTo,
  waitFor,
} from "../../../tools/shared/test-support/integration.ts";
import { kafkajsAdapter } from "../src/kafkajs.ts";

function kafkaConfig(broker: string, clientId: string): KafkaConfig {
  return {
    brokers: [broker],
    clientId,
    connectionTimeout: 1_000,
    authenticationTimeout: 1_000,
    requestTimeout: 1_000,
    enforceRequestTimeout: true,
    retry: { retries: 0 },
    logLevel: logLevel.NOTHING,
  };
}

function client(broker: string): Kafka {
  return new Kafka(kafkaConfig(broker, "healthzkit-integration"));
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "kafkajs real-service integration",
  () => {
    it("releases temporary admins and leaves a supplied client usable after kit close", async () => {
      const port = servicePort("KAFKA");
      const kafka = client(serviceUrl("KAFKA"));
      const owner = kafka.admin();
      let fail = false;
      const adapter = kafkajsAdapter({
        client: kafka,
        metadata: async () => {
          if (!fail) return {};
          // Empty topic names are rejected by the broker; no application topics are changed.
          await owner.createTopics({ topics: [{ topic: "" }], timeout: 1_000 });
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        await owner.connect();
        const baseline = socketsTo(port);
        for (let index = 0; index < 5; index++) {
          expect((await adapter.check()).status).toBe("ok");
          await waitFor(() => socketsTo(port) === baseline);
        }
        fail = true;
        const result = await adapter.check();
        expect(result.status).toBe("fail");
        expect(result.error).toMatchObject({
          errors: [{ type: "INVALID_TOPIC_EXCEPTION", topic: "" }],
        });
        await waitFor(() => socketsTo(port) === baseline);
        fail = false;
        expect((await adapter.check()).status).toBe("ok");
        await waitFor(() => socketsTo(port) === baseline);
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect((await owner.describeCluster()).brokers.length).toBeGreaterThan(0);
        expect(socketsTo(port)).toBe(baseline);
      } finally {
        await kit.close();
        await owner.disconnect();
      }
    }, 15_000);

    it("releases owned admins after success and failure and does not reconnect on kit close", async () => {
      const port = servicePort("KAFKA");
      const baseline = socketsTo(port);
      let fail = false;
      const adapter = kafkajsAdapter({
        config: kafkaConfig(serviceUrl("KAFKA"), "healthzkit-owned"),
        metadata: async (kafka) => {
          if (!fail) return {};
          const admin = kafka.admin();
          try {
            await admin.connect();
            await admin.createTopics({ topics: [{ topic: "" }], timeout: 1_000 });
          } finally {
            await admin.disconnect();
          }
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        expect((await adapter.check()).status).toBe("ok");
        await waitFor(() => socketsTo(port) === baseline);
        fail = true;
        const result = await adapter.check();
        expect(result.status).toBe("fail");
        expect(result.error).toMatchObject({
          errors: [{ type: "INVALID_TOPIC_EXCEPTION", topic: "" }],
        });
        await waitFor(() => socketsTo(port) === baseline);
        fail = false;
        expect((await adapter.check()).status).toBe("ok");
        await waitFor(() => socketsTo(port) === baseline);
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect(socketsTo(port)).toBe(baseline);
      } finally {
        await kit.close();
      }
    }, 15_000);

    it("disconnects temporary admins when the broker refuses the connection", async () => {
      const port = await refusedPort();
      const adapter = kafkajsAdapter({
        config: kafkaConfig(`127.0.0.1:${port}`, "healthzkit-refused"),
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
  },
);
