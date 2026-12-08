import { createPool, type Pool } from "mysql2/promise";
import { describe, expect, it } from "vite-plus/test";
import {
  assertDisposed,
  closeTwice,
  expectNoReconnect,
  readinessKit,
  refusedPort,
  serviceUrl,
  socketsTo,
  waitFor,
} from "../../../tools/shared/test-support/integration.ts";
import { mysql2Adapter } from "../src/mysql2.ts";

const limits = {
  connectionLimit: 1,
  waitForConnections: false,
  connectTimeout: 1_000,
};

function boundQuery(sql: string): string {
  return `SELECT /*+ MAX_EXECUTION_TIME(1000) */ ${sql.replace(/^SELECT\s+/i, "")}`;
}

async function threads(observer: Pool): Promise<number> {
  const user = decodeURIComponent(new URL(serviceUrl("MYSQL")).username);
  const [rows] = await observer.query(
    "SELECT COUNT(*) AS n FROM information_schema.processlist WHERE USER = ? AND ID <> CONNECTION_ID()",
    [user],
  );
  return Number((rows as Array<{ n: number | string }>)[0]?.n ?? 0);
}

async function commandFor(observer: Pool, id: number): Promise<string | undefined> {
  const [rows] = await observer.query(
    "SELECT COMMAND AS command FROM information_schema.processlist WHERE ID = ?",
    [id],
  );
  return (rows as Array<{ command: string }>)[0]?.command;
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "mysql2 real-service integration",
  () => {
    it("releases a supplied pool after probes and SQL errors and leaves it open after kit close", async () => {
      const pool = createPool({
        uri: serviceUrl("MYSQL"),
        ...limits,
      });
      pool.pool.on("connection", (connection) => {
        connection.query(
          { sql: "SET SESSION MAX_EXECUTION_TIME=1000", timeout: 1_000 },
          (error) => {
            if (error) connection.destroy();
          },
        );
      });
      const adapter = mysql2Adapter({ client: pool });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 5; index++) {
          expect((await adapter.check()).status).toBe("ok");
        }
        const failed = await mysql2Adapter({
          client: pool,
          query: "SELECT healthzkit_missing_column",
        }).check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({ code: "ER_BAD_FIELD_ERROR" });
        expect((await adapter.check()).status).toBe("ok");
        await closeTwice(kit);
        await pool.query({ sql: "SELECT 1", timeout: 1_000 });
        assertDisposed(await adapter.check());
        await pool.query({ sql: "SELECT 1", timeout: 1_000 });
      } finally {
        await kit.close();
        await pool.end();
      }
    }, 15_000);

    it("releases an owned pool after success and SQL errors and closes it on kit close", async () => {
      const observer = createPool({ uri: serviceUrl("MYSQL"), ...limits });
      let connectionId: number | undefined;
      const adapter = mysql2Adapter({
        connectionString: serviceUrl("MYSQL"),
        connectionOptions: limits,
        query: boundQuery("SELECT 1"),
        metadata: async (connection) => {
          const [rows] = await connection.query({
            sql: "SELECT CONNECTION_ID() AS id",
            timeout: 1_000,
          });
          connectionId = Number((rows as Array<{ id: number }>)[0]?.id);
          return {};
        },
      });
      const failing = mysql2Adapter({
        connectionString: serviceUrl("MYSQL"),
        connectionOptions: limits,
        query: "SELECT healthzkit_missing_column",
      });
      const kit = readinessKit(adapter);
      const failureKit = readinessKit(failing);
      try {
        const baseline = await threads(observer);
        expect((await adapter.check()).status).toBe("ok");
        expect((await adapter.check()).status).toBe("ok");
        expect(connectionId).toEqual(expect.any(Number));
        expect(await commandFor(observer, connectionId!)).toBe("Sleep");
        expect(await threads(observer)).toBe(baseline + 1);

        const firstFailure = await failing.check();
        const secondFailure = await failing.check();
        expect(firstFailure.error).toMatchObject({ code: "ER_BAD_FIELD_ERROR" });
        expect(secondFailure.error).toMatchObject({ code: "ER_BAD_FIELD_ERROR" });
        expect(await threads(observer)).toBe(baseline + 2);

        await closeTwice(kit);
        await waitFor(async () => (await commandFor(observer, connectionId!)) === undefined);
        expect(await threads(observer)).toBe(baseline + 1);
        await closeTwice(failureKit);
        await waitFor(async () => (await threads(observer)) === baseline);
        assertDisposed(await adapter.check());
        assertDisposed(await failing.check());
        expect(await threads(observer)).toBe(baseline);
      } finally {
        await kit.close();
        await failureKit.close();
        await observer.end();
      }
    }, 15_000);

    it("reports repeated refused connections and lets the owner close the supplied pool", async () => {
      const port = await refusedPort();
      const pool = createPool({
        host: "127.0.0.1",
        port,
        user: "healthzkit",
        ...limits,
      });
      const adapter = mysql2Adapter({ client: pool });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 3; index++) {
          const result = await adapter.check();
          expect(result.status).toBe("fail");
          expect(result.error).toBeTruthy();
        }
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect(socketsTo(port)).toBe(0);
      } finally {
        await kit.close();
        await pool.end();
      }
    }, 15_000);

    it("does not keep an owned pool after a refused connection", async () => {
      const port = await refusedPort();
      const url = new URL(serviceUrl("MYSQL"));
      url.hostname = "127.0.0.1";
      url.port = String(port);
      const adapter = mysql2Adapter({
        connectionString: url.toString(),
        connectionOptions: limits,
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
