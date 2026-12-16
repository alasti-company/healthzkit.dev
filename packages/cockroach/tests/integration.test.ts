import { Pool } from "pg";
import { describe, expect, it } from "vite-plus/test";
import {
  assertDisposed,
  closeTwice,
  expectNoReconnect,
  marker,
  readinessKit,
  refusedPort,
  serviceUrl,
  socketsTo,
  waitFor,
} from "../../../tools/shared/test-support/integration.ts";
import { cockroachPgAdapter } from "../src/pg.ts";

const integration = process.env.HEALTHZKIT_INTEGRATION === "1";
const driverBounds = { connectionTimeoutMillis: 1_000 };

function ownedUrl(name: string): string {
  const url = new URL(serviceUrl("COCKROACH"));
  url.searchParams.set("application_name", name);
  url.searchParams.set("statement_timeout", "1000");
  url.searchParams.set("query_timeout", "1000");
  return url.toString();
}

// CockroachDB serves an empty pg_stat_activity, so read its own session registry.
// Ended sessions can stay listed as CLOSED in the closed-session cache.
async function sessions(observer: Pool, name: string): Promise<Array<{ status: string }>> {
  const result = await observer.query(
    "SELECT status FROM crdb_internal.cluster_sessions WHERE application_name = $1 AND status <> 'CLOSED'",
    [name],
  );
  return result.rows as Array<{ status: string }>;
}

function observerPool(): Pool {
  return new Pool({ connectionString: serviceUrl("COCKROACH"), max: 1, ...driverBounds });
}

describe.skipIf(!integration)("cockroach pg real-service integration", () => {
  it("reuses a pool, releases successful and failed queries, and keeps a supplied pool open after kit close", async () => {
    const pool = new Pool({ connectionString: serviceUrl("COCKROACH"), max: 1, ...driverBounds });
    const adapter = cockroachPgAdapter({
      client: pool,
      metadata: async (client) => ({
        version: (await client.query<{ version: string }>("SELECT version()")).rows[0]?.version,
      }),
    });
    const kit = readinessKit(adapter);
    try {
      for (let index = 0; index < 10; index++) {
        const result = await adapter.check();
        expect(result.status).toBe("ok");
        expect(result.metadata?.version).toMatch(/^CockroachDB CCL v26\.2\./);
        expect(pool.totalCount).toBe(1);
        expect(pool.idleCount).toBe(1);
        expect(pool.waitingCount).toBe(0);
      }
      const failing = cockroachPgAdapter({
        client: pool,
        query: "SELECT healthzkit_missing_column",
      });
      const failed = await failing.check();
      expect(failed.status).toBe("fail");
      expect(failed.error).toMatchObject({ code: "42703" });
      expect(pool.idleCount).toBe(1);
      expect(pool.waitingCount).toBe(0);
      expect((await adapter.check()).status).toBe("ok");
      await closeTwice(kit);
      expect(pool.totalCount).toBe(1);
      expect(pool.idleCount).toBe(1);
      expect((await pool.query("SELECT 1")).rowCount).toBe(1);
      assertDisposed(await adapter.check());
      expect(pool.idleCount).toBe(1);
    } finally {
      await kit.close();
      await pool.end();
    }
    expect(pool.totalCount).toBe(0);
  }, 15_000);

  it("releases borrowed clients and closes an owned pool", async () => {
    const observer = observerPool();
    const successName = marker("hz-crdb-owned");
    const failureName = marker("hz-crdb-fail");
    const success = cockroachPgAdapter({
      connectionString: ownedUrl(successName),
      pgOption: driverBounds,
    });
    const failure = cockroachPgAdapter({
      connectionString: ownedUrl(failureName),
      pgOption: driverBounds,
      query: "SELECT healthzkit_missing_column",
    });
    const successKit = readinessKit(success);
    const failureKit = readinessKit(failure);
    try {
      expect((await success.check()).status).toBe("ok");
      expect((await success.check()).status).toBe("ok");
      expect(await sessions(observer, successName)).toEqual([{ status: "IDLE" }]);

      expect((await failure.check()).status).toBe("fail");
      expect((await failure.check()).status).toBe("fail");
      expect(await sessions(observer, failureName)).toEqual([{ status: "IDLE" }]);

      await closeTwice(successKit);
      await closeTwice(failureKit);
      await waitFor(async () => (await sessions(observer, successName)).length === 0);
      await waitFor(async () => (await sessions(observer, failureName)).length === 0);
      assertDisposed(await success.check());
      assertDisposed(await failure.check());
      expect(await sessions(observer, successName)).toEqual([]);
      expect(await sessions(observer, failureName)).toEqual([]);
    } finally {
      await successKit.close();
      await failureKit.close();
      await observer.end();
    }
  }, 15_000);

  it("reports an unavailable service and does not retain a supplied pool's failed connections", async () => {
    const port = await refusedPort();
    const pool = new Pool({
      host: "127.0.0.1",
      port,
      user: "healthzkit",
      database: "healthzkit",
      max: 1,
      ...driverBounds,
    });
    const adapter = cockroachPgAdapter({ client: pool });
    const kit = readinessKit(adapter);
    try {
      for (let index = 0; index < 3; index++) {
        const result = await adapter.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
        expect(pool.totalCount).toBe(0);
        expect(pool.waitingCount).toBe(0);
      }
      await closeTwice(kit);
      expect(pool.totalCount).toBe(0);
      assertDisposed(await adapter.check());
      expect(pool.totalCount).toBe(0);
    } finally {
      await kit.close();
      await pool.end();
    }
  }, 15_000);

  it("does not keep an owned pool after a refused connection", async () => {
    const port = await refusedPort();
    const name = marker("hz-crdb-refused");
    const adapter = cockroachPgAdapter({
      connectionString: `postgres://healthzkit@127.0.0.1:${port}/healthzkit?application_name=${name}&statement_timeout=1000&query_timeout=1000`,
      pgOption: driverBounds,
    });
    const kit = readinessKit(adapter);
    const observer = observerPool();
    try {
      for (let index = 0; index < 3; index++) {
        const result = await adapter.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
        expect(socketsTo(port)).toBe(0);
      }
      expect(await sessions(observer, name)).toEqual([]);
      await closeTwice(kit);
      assertDisposed(await adapter.check());
      expect(socketsTo(port)).toBe(0);
      await expectNoReconnect(port, 400);
      expect(await sessions(observer, name)).toEqual([]);
    } finally {
      await kit.close();
      await observer.end();
    }
  }, 15_000);
});
