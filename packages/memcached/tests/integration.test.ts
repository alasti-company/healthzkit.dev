import Memcached from "memcached";
import { Client as MemjsClient } from "memjs";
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
import { memcachedAdapter } from "../src/memcached.ts";
import { memjsAdapter } from "../src/memjs.ts";

const memcachedOptions = {
  timeout: 1_000,
  retries: 0,
  retry: 30_000,
  reconnect: 30_000,
  failures: 0,
};

type MemcachedCommand = Memcached & {
  command: (
    compiler: () => {
      key: string;
      type: string;
      command: string;
      callback: (error: unknown) => void;
    },
  ) => void;
};

function unknownMemcachedCommand(client: Memcached): Promise<void> {
  return new Promise((resolve, reject) => {
    (client as MemcachedCommand).command(() => ({
      key: "healthzkit",
      type: "version",
      command: "healthzkit_unknown_command",
      callback: (error: unknown) => {
        if (error) {
          const cause = Array.isArray(error) ? error[0] : error;
          reject(cause instanceof Error ? cause : new Error(String(cause)));
          return;
        }
        reject(new Error("memcached accepted an unknown command"));
      },
    }));
  });
}

type MemjsCommand = MemjsClient & {
  perform: (
    key: string,
    request: Buffer,
    seq: number,
    callback: (error: Error | null, response?: { header?: { status?: number } }) => void,
  ) => void;
  incrSeq: () => void;
  seq: number;
};

function unknownMemjsCommand(client: MemjsClient): Promise<void> {
  const command = client as MemjsCommand;
  command.incrSeq();
  const header = Buffer.alloc(24);
  header.writeUInt8(0x80, 0);
  header.writeUInt8(0xff, 1);
  header.writeUInt32BE(command.seq, 12);
  return new Promise((resolve, reject) => {
    command.perform("healthzkit", header, command.seq, (error, response) => {
      if (error) {
        reject(error);
        return;
      }
      const status = response?.header?.status;
      if (status) {
        reject(new Error(`memcached status ${status}`));
        return;
      }
      reject(new Error("memcached accepted an unknown command"));
    });
  });
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "memcached real-service integration",
  () => {
    it("reuses a supplied client after an unknown command and kit close", async () => {
      const port = servicePort("MEMCACHED");
      const servers = serviceUrl("MEMCACHED");
      const client = new Memcached(servers, memcachedOptions);
      client.on("failure", () => {});
      client.on("issue", () => {});
      const adapter = memcachedAdapter({ client });
      const failing = memcachedAdapter({
        client,
        metadata: async (resolved) => {
          await unknownMemcachedCommand(resolved);
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 5; index++) {
          expect((await adapter.check()).status).toBe("ok");
        }
        const baseline = socketsTo(port);
        expect(baseline).toBeGreaterThan(0);
        const failure = await failing.check();
        expect(failure.status).toBe("fail");
        expect(failure.error).toMatchObject({ message: expect.stringMatching(/ERROR/i) });
        expect((await adapter.check()).status).toBe("ok");
        expect(socketsTo(port)).toBe(baseline);
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect(socketsTo(port)).toBe(baseline);
      } finally {
        await kit.close();
        client.end();
        await waitFor(() => socketsTo(port) === 0, 2_000);
      }
    }, 15_000);

    it("closes an owned client after an unknown command and does not reconnect", async () => {
      const port = servicePort("MEMCACHED");
      const baseline = socketsTo(port);
      let fail = true;
      const adapter = memcachedAdapter({
        servers: serviceUrl("MEMCACHED"),
        options: memcachedOptions,
        metadata: async (client) => {
          if (!fail) return {};
          fail = false;
          await unknownMemcachedCommand(client);
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        const failed = await adapter.check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({ message: expect.stringMatching(/ERROR/i) });
        await waitFor(() => socketsTo(port) > baseline, 2_000);
        expect((await adapter.check()).status).toBe("ok");
        await closeTwice(kit);
        await waitFor(() => socketsTo(port) === baseline, 2_000);
        assertDisposed(await adapter.check());
      } finally {
        await kit.close();
      }
    }, 15_000);

    it("reports a refused connection and does not reconnect an owned client", async () => {
      const port = await refusedPort();
      const adapter = memcachedAdapter({
        servers: `127.0.0.1:${port}`,
        options: memcachedOptions,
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

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "memjs real-service integration",
  () => {
    const memjsOptions = {
      retries: 0,
      timeout: 1,
      conntimeout: 1,
      logger: { log() {} },
    };

    it("reuses a supplied client after an unknown command and kit close", async () => {
      const port = servicePort("MEMCACHED");
      const client = MemjsClient.create(serviceUrl("MEMCACHED"), memjsOptions);
      const adapter = memjsAdapter({ client });
      const failing = memjsAdapter({
        client,
        metadata: async (resolved) => {
          await unknownMemjsCommand(resolved);
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 5; index++) {
          expect((await adapter.check()).status).toBe("ok");
        }
        const baseline = socketsTo(port);
        expect(baseline).toBeGreaterThan(0);
        const failure = await failing.check();
        expect(failure.status).toBe("fail");
        expect(failure.error).toMatchObject({ message: expect.stringMatching(/status \d+/) });
        expect((await adapter.check()).status).toBe("ok");
        expect(socketsTo(port)).toBeGreaterThan(0);
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect(await client.get("healthzkit:still-open")).toBeDefined();
      } finally {
        await kit.close();
        client.close();
        await waitFor(() => socketsTo(port) === 0, 2_000);
      }
    }, 15_000);

    it("closes an owned client after an unknown command and does not reconnect", async () => {
      const port = servicePort("MEMCACHED");
      const baseline = socketsTo(port);
      let fail = true;
      const adapter = memjsAdapter({
        servers: serviceUrl("MEMCACHED"),
        options: memjsOptions,
        metadata: async (client) => {
          if (!fail) return {};
          fail = false;
          await unknownMemjsCommand(client);
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        const failed = await adapter.check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({ message: expect.stringMatching(/status \d+/) });
        await waitFor(() => socketsTo(port) > baseline, 2_000);
        expect((await adapter.check()).status).toBe("ok");
        await closeTwice(kit);
        await waitFor(() => socketsTo(port) === baseline, 2_000);
        assertDisposed(await adapter.check());
      } finally {
        await kit.close();
      }
    }, 15_000);

    it("reports a refused connection and does not reconnect an owned client", async () => {
      const port = await refusedPort();
      const adapter = memjsAdapter({
        servers: `127.0.0.1:${port}`,
        options: memjsOptions,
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
