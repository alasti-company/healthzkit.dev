import { Agent } from "node:http";
import { Client, type ClientOptions } from "minio";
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
import { minioAdapter } from "../src/minio.ts";

function minioConfig(raw: string, port = Number(new URL(raw).port)): ClientOptions {
  const url = new URL(raw);
  return {
    endPoint: url.hostname,
    port,
    useSSL: url.protocol === "https:",
    accessKey: decodeURIComponent(url.username),
    secretKey: decodeURIComponent(url.password),
    region: "us-east-1",
    retryOptions: { disableRetry: true },
  };
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "minio real-service integration",
  () => {
    it("reuses a supplied client after a missing bucket and leaves its agent open", async () => {
      const port = servicePort("MINIO");
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const client = new Client({ ...minioConfig(serviceUrl("MINIO")), transportAgent: agent });
      const adapter = minioAdapter({ client });
      const failing = minioAdapter({
        client,
        metadata: async (resolved) => {
          await resolved.statObject("healthzkit-missing-bucket", "healthzkit-missing-object");
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 5; index++) {
          expect((await adapter.check()).status).toBe("ok");
        }
        const failure = await failing.check();
        expect(failure.status).toBe("fail");
        expect(failure.error).toMatchObject({
          code: expect.stringMatching(/NoSuchBucket|NotFound/),
        });
        expect((await adapter.check()).status).toBe("ok");
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect((await client.listBuckets()).length).toBeGreaterThanOrEqual(0);
      } finally {
        await kit.close();
        agent.destroy();
        await waitFor(() => socketsTo(port) === 0, 2_000);
      }
    }, 15_000);

    it("destroys the agent for an owned client after a missing bucket", async () => {
      const port = servicePort("MINIO");
      const baseline = socketsTo(port);
      let fail = true;
      const adapter = minioAdapter({
        config: minioConfig(serviceUrl("MINIO")),
        metadata: async (client) => {
          if (!fail) return {};
          fail = false;
          await client.statObject("healthzkit-missing-bucket", "healthzkit-missing-object");
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        const failed = await adapter.check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({
          code: expect.stringMatching(/NoSuchBucket|NotFound/),
        });
        expect((await adapter.check()).status).toBe("ok");
        await closeTwice(kit);
        expect(socketsTo(port)).toBe(baseline);
        assertDisposed(await adapter.check());
      } finally {
        await kit.close();
      }
    }, 15_000);

    it("reports a refused connection and destroys the owned agent", async () => {
      const port = await refusedPort();
      const adapter = minioAdapter({
        config: minioConfig(serviceUrl("MINIO"), port),
      });
      const kit = readinessKit(adapter);
      try {
        const result = await adapter.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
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
