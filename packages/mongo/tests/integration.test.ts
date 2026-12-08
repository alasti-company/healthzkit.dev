import { MongoClient } from "mongodb";
import mongoose from "mongoose";
import { describe, expect, it } from "vite-plus/test";
import {
  assertDisposed,
  closeTwice,
  delay,
  expectNoReconnect,
  marker,
  readinessKit,
  refusedPort,
  serviceUrl,
  waitFor,
} from "../../../tools/shared/test-support/integration.ts";
import { mongodbAdapter } from "../src/mongodb.ts";
import { mongooseAdapter } from "../src/mongoose.ts";

const timeouts = {
  serverSelectionTimeoutMS: 1_000,
  connectTimeoutMS: 1_000,
  socketTimeoutMS: 1_000,
  waitQueueTimeoutMS: 1_000,
  maxPoolSize: 1,
  retryReads: false,
  retryWrites: false,
};

async function namedConnections(client: MongoClient, appName: string): Promise<number> {
  // The currentOp command omits idle connections on MongoDB 8. The aggregation includes them.
  const ops = await client
    .db("admin")
    .aggregate([{ $currentOp: { allUsers: true, idleConnections: true } }])
    .toArray();
  return ops.filter((op) => {
    const metadata = op.clientMetadata as { application?: { name?: string } } | undefined;
    const name = typeof op.appName === "string" ? op.appName : metadata?.application?.name;
    return name === appName;
  }).length;
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "MongoDB real-service integration",
  () => {
    it("reuses a caller-owned MongoClient after probes, a server error, and kit close", async () => {
      const client = new MongoClient(serviceUrl("MONGO"), timeouts);
      const adapter = mongodbAdapter({ client });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 5; index++) {
          expect((await adapter.check()).status).toBe("ok");
        }
        const failing = mongodbAdapter({
          client,
          metadata: async (resolved) => {
            await resolved
              .db("admin")
              .command({ healthzkitMissingCommand: 1 }, { timeoutMS: 1_000 });
            return {};
          },
        });
        const result = await failing.check();
        expect(result.status).toBe("fail");
        expect(result.error).toMatchObject({ code: 59 });
        expect((await adapter.check()).status).toBe("ok");
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        await client.db("admin").command({ ping: 1 }, { timeoutMS: 1_000 });
      } finally {
        await kit.close();
        await client.close();
      }
    }, 15_000);

    it("releases an owned MongoClient across a failed command and closes it on kit close", async () => {
      const appName = marker("hz-mongo-owned");
      const observer = new MongoClient(serviceUrl("MONGO"), {
        ...timeouts,
        appName: marker("hz-mongo-observer"),
      });
      let fail = true;
      const adapter = mongodbAdapter({
        connectionString: serviceUrl("MONGO"),
        mongoOptions: { ...timeouts, appName },
        metadata: async (client) => {
          if (!fail) return {};
          fail = false;
          await client.db("admin").command({ healthzkitMissingCommand: 1 }, { timeoutMS: 1_000 });
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        await observer.connect();
        const failed = await adapter.check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({ code: 59 });
        const open = await namedConnections(observer, appName);
        expect(open).toBeGreaterThan(0);
        expect((await adapter.check()).status).toBe("ok");
        expect(await namedConnections(observer, appName)).toBe(open);
        await closeTwice(kit);
        await waitFor(async () => (await namedConnections(observer, appName)) === 0, 2_000);
        assertDisposed(await adapter.check());
        expect(await namedConnections(observer, appName)).toBe(0);
      } finally {
        await kit.close();
        await observer.close();
      }
    }, 15_000);

    it("preserves an isolated Mongoose connection after probes, a server error, and kit close", async () => {
      const connection = mongoose.createConnection();
      const adapter = mongooseAdapter({ connection });
      const kit = readinessKit(adapter);
      try {
        await connection.openUri(serviceUrl("MONGO"), timeouts);
        for (let index = 0; index < 5; index++) {
          expect((await adapter.check()).status).toBe("ok");
        }
        const result = await mongooseAdapter({
          connection,
          metadata: async () => {
            await connection.db!.command({ healthzkitMissingCommand: 1 }, { timeoutMS: 1_000 });
            return {};
          },
        }).check();
        expect(result.status).toBe("fail");
        expect(result.error).toMatchObject({ code: 59 });
        expect((await adapter.check()).status).toBe("ok");
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        await connection.db!.command({ ping: 1 }, { timeoutMS: 1_000 });
        expect(connection.readyState).toBe(1);
      } finally {
        await kit.close();
        await connection.close();
      }
      expect(connection.readyState).toBe(0);
    }, 15_000);

    it("closes an owned Mongoose connection on kit close after a failed command", async () => {
      const appName = marker("hz-mongoose-owned");
      const observer = new MongoClient(serviceUrl("MONGO"), {
        ...timeouts,
        appName: marker("hz-mongoose-observer"),
      });
      let fail = true;
      const adapter = mongooseAdapter({
        connectionString: serviceUrl("MONGO"),
        mongooseOptions: { ...timeouts, appName },
        metadata: async (conn) => {
          if (!fail) return {};
          fail = false;
          const db = "db" in conn ? conn.db : conn.connection.db;
          if (!db) throw new Error("mongoose adapter: database unavailable");
          await db.admin().command({ healthzkitMissingCommand: 1 }, { timeoutMS: 1_000 });
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        await observer.connect();
        const failed = await adapter.check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({ code: 59 });
        const open = await namedConnections(observer, appName);
        expect(open).toBeGreaterThan(0);
        expect((await adapter.check()).status).toBe("ok");
        expect(await namedConnections(observer, appName)).toBe(open);
        await closeTwice(kit);
        await waitFor(async () => (await namedConnections(observer, appName)) === 0, 2_000);
        assertDisposed(await adapter.check());
        expect(await namedConnections(observer, appName)).toBe(0);
      } finally {
        await kit.close();
        await observer.close();
      }
    }, 15_000);

    it("reports refused connections with bounded server selection for both supplied drivers", async () => {
      const port = await refusedPort();
      const url = `mongodb://127.0.0.1:${port}/healthzkit`;
      const client = new MongoClient(url, timeouts);
      const connection = mongoose.createConnection();
      const adapter = mongodbAdapter({ client });
      const mongoKit = readinessKit(adapter);
      const mongooseCheck = mongooseAdapter({ connection });
      const mongooseKit = readinessKit(mongooseCheck);
      try {
        for (let index = 0; index < 3; index++) {
          const result = await adapter.check();
          expect(result.status).toBe("fail");
          expect(result.error).toBeTruthy();
        }
        await closeTwice(mongoKit);
        assertDisposed(await adapter.check());
        // Attach the rejection handler before passing the connecting connection to the adapter.
        const opening = connection.openUri(url, timeouts).catch(() => undefined);
        const result = await mongooseCheck.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
        await closeTwice(mongooseKit);
        await opening;
      } finally {
        await mongoKit.close();
        await mongooseKit.close();
        await client.close();
        await connection.close();
      }
    }, 15_000);

    it("does not keep owned clients after a refused connection", async () => {
      const mongoPort = await refusedPort();
      const mongoName = marker("hz-mongo-refused");
      const mongo = mongodbAdapter({
        connectionString: `mongodb://127.0.0.1:${mongoPort}/healthzkit`,
        mongoOptions: {
          ...timeouts,
          appName: mongoName,
          heartbeatFrequencyMS: 500,
        },
      });
      const mongoKit = readinessKit(mongo);
      try {
        const result = await mongo.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
        await closeTwice(mongoKit);
        await delay(200);
        assertDisposed(await mongo.check());
        await expectNoReconnect(mongoPort, 1_200);
      } finally {
        await mongoKit.close();
      }

      const mongoosePort = await refusedPort();
      const mongooseCheck = mongooseAdapter({
        connectionString: `mongodb://127.0.0.1:${mongoosePort}/healthzkit`,
        mongooseOptions: {
          ...timeouts,
          appName: marker("hz-mongoose-refused"),
          heartbeatFrequencyMS: 500,
        },
      });
      const mongooseKit = readinessKit(mongooseCheck);
      try {
        const result = await mongooseCheck.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
        await expectNoReconnect(mongoosePort, 1_200);
        await closeTwice(mongooseKit);
        assertDisposed(await mongooseCheck.check());
        await expectNoReconnect(mongoosePort, 1_200);
      } finally {
        await mongooseKit.close();
      }
    }, 15_000);
  },
);
