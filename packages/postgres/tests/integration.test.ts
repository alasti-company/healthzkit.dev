import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { Pool } from "pg";
import postgres from "postgres";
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
import { pgAdapter } from "../src/pg.ts";
import { postgresJsAdapter } from "../src/postgres.ts";

const integration = process.env.HEALTHZKIT_INTEGRATION === "1";

function ownedUrl(name: string): string {
  const url = new URL(serviceUrl("POSTGRES"));
  url.searchParams.set("application_name", name);
  url.searchParams.set("statement_timeout", "1000");
  url.searchParams.set("query_timeout", "1000");
  return url.toString();
}

async function backends(observer: Pool, name: string): Promise<Array<{ state: string | null }>> {
  const result = await observer.query(
    "SELECT state FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()",
    [name],
  );
  return result.rows as Array<{ state: string | null }>;
}

describe.skipIf(!integration)("pg real-service integration", () => {
  it("reuses a pool, releases successful and failed queries, and keeps a supplied pool open after kit close", async () => {
    const pool = new Pool({
      connectionString: serviceUrl("POSTGRES"),
      max: 1,
      connectionTimeoutMillis: 1_000,
    });
    const adapter = pgAdapter({ client: pool });
    const kit = readinessKit(adapter);
    try {
      for (let index = 0; index < 10; index++) {
        expect((await adapter.check()).status).toBe("ok");
        expect(pool.totalCount).toBe(1);
        expect(pool.idleCount).toBe(1);
        expect(pool.waitingCount).toBe(0);
      }
      const failing = pgAdapter({ client: pool, query: "SELECT healthzkit_missing_column" });
      expect((await failing.check()).status).toBe("fail");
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
    const observer = new Pool({
      connectionString: serviceUrl("POSTGRES"),
      max: 1,
      connectionTimeoutMillis: 1_000,
    });
    const successName = marker("hz-pg-owned");
    const failureName = marker("hz-pg-fail");
    const success = pgAdapter({ connectionString: ownedUrl(successName) });
    const failure = pgAdapter({
      connectionString: ownedUrl(failureName),
      query: "SELECT healthzkit_missing_column",
    });
    const successKit = readinessKit(success);
    const failureKit = readinessKit(failure);
    try {
      expect((await success.check()).status).toBe("ok");
      expect((await success.check()).status).toBe("ok");
      expect(await backends(observer, successName)).toEqual([{ state: "idle" }]);

      expect((await failure.check()).status).toBe("fail");
      expect((await failure.check()).status).toBe("fail");
      expect(await backends(observer, failureName)).toEqual([{ state: "idle" }]);

      await closeTwice(successKit);
      await closeTwice(failureKit);
      await waitFor(async () => (await backends(observer, successName)).length === 0);
      await waitFor(async () => (await backends(observer, failureName)).length === 0);
      assertDisposed(await success.check());
      assertDisposed(await failure.check());
      expect(await backends(observer, successName)).toEqual([]);
      expect(await backends(observer, failureName)).toEqual([]);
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
      connectionTimeoutMillis: 1_000,
      max: 1,
    });
    const adapter = pgAdapter({ client: pool });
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
    const name = marker("hz-pg-refused");
    const adapter = pgAdapter({
      connectionString: `postgres://healthzkit:healthzkit@127.0.0.1:${port}/healthzkit?application_name=${name}&statement_timeout=1000&query_timeout=1000`,
    });
    const kit = readinessKit(adapter);
    const observer = new Pool({
      connectionString: serviceUrl("POSTGRES"),
      max: 1,
      connectionTimeoutMillis: 1_000,
    });
    try {
      for (let index = 0; index < 3; index++) {
        const result = await adapter.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
        expect(socketsTo(port)).toBe(0);
      }
      expect(await backends(observer, name)).toEqual([]);
      await closeTwice(kit);
      assertDisposed(await adapter.check());
      expect(socketsTo(port)).toBe(0);
      await expectNoReconnect(port, 400);
      expect(await backends(observer, name)).toEqual([]);
    } finally {
      await kit.close();
      await observer.end();
    }
  }, 15_000);
});

function postgresJsUrl(name: string): string {
  const url = new URL(serviceUrl("POSTGRES"));
  url.searchParams.set("application_name", name);
  url.searchParams.set("connect_timeout", "1");
  url.searchParams.set("statement_timeout", "1000");
  return url.toString();
}

describe.skipIf(!integration)("postgres.js real-service integration", () => {
  it("reuses a supplied client, reports a SQL error, and leaves the client open after kit close", async () => {
    const sql = postgres(serviceUrl("POSTGRES"), { max: 1, connect_timeout: 1 });
    const adapter = postgresJsAdapter({ client: sql });
    const kit = readinessKit(adapter);
    try {
      for (let index = 0; index < 10; index++) {
        expect((await adapter.check()).status).toBe("ok");
      }
      expect((await adapter.check({ signal: AbortSignal.abort() })).status).toBe("ok");
      const failing = postgresJsAdapter({
        client: sql,
        query: "SELECT healthzkit_missing_column",
      });
      expect((await failing.check()).status).toBe("fail");
      expect((await adapter.check()).status).toBe("ok");
      await closeTwice(kit);
      expect(await sql`SELECT 1`).toHaveLength(1);
      assertDisposed(await adapter.check());
      expect(await sql`SELECT 1`).toHaveLength(1);
    } finally {
      await kit.close();
      await sql.end({ timeout: 1 });
    }
  }, 15_000);

  it("reports the abort reason during cold startup and recovers on the same owned pool", async () => {
    const target = new URL(serviceUrl("POSTGRES"));
    const sockets = new Set<Socket>();
    const upstreamHost = target.hostname;
    const upstreamPort = Number(target.port || "5432");
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let startupReceived = false;
    let released = false;
    function release() {
      released = true;
      openGate();
    }
    const proxy = createServer((client) => {
      sockets.add(client);
      client.once("close", () => sockets.delete(client));
      client.on("error", () => client.destroy());
      function forward(startup?: Buffer) {
        if (client.destroyed) return;
        const upstream = createConnection({
          host: upstreamHost,
          port: upstreamPort,
        });
        sockets.add(upstream);
        upstream.on("error", () => client.destroy());
        upstream.once("close", () => {
          sockets.delete(upstream);
          client.destroy();
        });
        client.once("close", () => upstream.destroy());
        if (startup) upstream.write(startup);
        client.pipe(upstream).pipe(client);
      }
      if (released) {
        forward();
      } else {
        // Hold the first handshake before forwarding anything to PostgreSQL.
        client.once("data", (startup: Buffer) => {
          client.pause();
          startupReceived = true;
          void gate.then(() => forward(startup));
        });
      }
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    target.hostname = "127.0.0.1";
    target.port = String(address.port);
    target.searchParams.set("sslmode", "disable");
    target.searchParams.set("connect_timeout", "5");
    const adapter = postgresJsAdapter({ connectionString: target.toString() });
    const controller = new AbortController();
    const reason = new Error("readiness check deadline");
    try {
      let finished = false;
      const first = adapter.check({ signal: controller.signal }).then((result) => {
        finished = true;
        return result;
      });
      await waitFor(() => startupReceived, 2_000);
      controller.abort(reason);
      await waitFor(() => finished, 2_000);
      const result = await first;
      expect(result.status).toBe("fail");
      expect(result.error).toBe(reason);

      release();
      const recovered = await adapter.check();
      expect(recovered.status, String(recovered.error)).toBe("ok");
    } finally {
      release();
      try {
        await adapter.dispose?.();
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    }
  }, 15_000);

  it("keeps an owned client usable after a SQL error and closes it on kit close", async () => {
    const observer = new Pool({
      connectionString: serviceUrl("POSTGRES"),
      max: 1,
      connectionTimeoutMillis: 1_000,
    });
    const successName = marker("hz-pjs-owned");
    const failureName = marker("hz-pjs-fail");
    const success = postgresJsAdapter({ connectionString: postgresJsUrl(successName) });
    const failure = postgresJsAdapter({
      connectionString: postgresJsUrl(failureName),
      query: "SELECT healthzkit_missing_column",
    });
    const successKit = readinessKit(success);
    const failureKit = readinessKit(failure);
    try {
      expect((await success.check()).status).toBe("ok");
      expect((await success.check()).status).toBe("ok");
      expect(await backends(observer, successName)).toEqual([{ state: "idle" }]);

      expect((await failure.check()).status).toBe("fail");
      expect((await failure.check()).status).toBe("fail");
      expect(await backends(observer, failureName)).toEqual([{ state: "idle" }]);

      await closeTwice(successKit);
      await closeTwice(failureKit);
      await waitFor(async () => (await backends(observer, successName)).length === 0);
      await waitFor(async () => (await backends(observer, failureName)).length === 0);
      assertDisposed(await success.check());
      assertDisposed(await failure.check());
      expect(await backends(observer, successName)).toEqual([]);
      expect(await backends(observer, failureName)).toEqual([]);
    } finally {
      await successKit.close();
      await failureKit.close();
      await observer.end();
    }
  }, 15_000);

  it("reports a refused connection and leaves a supplied client for the caller to end", async () => {
    const port = await refusedPort();
    const sql = postgres(`postgres://healthzkit:healthzkit@127.0.0.1:${port}/healthzkit`, {
      max: 1,
      connect_timeout: 1,
    });
    const adapter = postgresJsAdapter({ client: sql });
    const kit = readinessKit(adapter);
    try {
      for (let index = 0; index < 3; index++) {
        const result = await adapter.check();
        expect(result.status).toBe("fail");
        expect(result.error).toBeTruthy();
      }
      await closeTwice(kit);
      assertDisposed(await adapter.check());
    } finally {
      await kit.close();
      await sql.end({ timeout: 1 });
    }
  }, 15_000);

  it("does not keep an owned client after a refused connection", async () => {
    const port = await refusedPort();
    const name = marker("hz-pjs-refused");
    const adapter = postgresJsAdapter({
      connectionString: `postgres://healthzkit:healthzkit@127.0.0.1:${port}/healthzkit?application_name=${name}&connect_timeout=1&statement_timeout=1000`,
    });
    const kit = readinessKit(adapter);
    const observer = new Pool({
      connectionString: serviceUrl("POSTGRES"),
      max: 1,
      connectionTimeoutMillis: 1_000,
    });
    try {
      const result = await adapter.check();
      expect(result.status).toBe("fail");
      expect(result.error).toBeTruthy();
      expect(socketsTo(port)).toBe(0);
      expect(await backends(observer, name)).toEqual([]);
      await closeTwice(kit);
      assertDisposed(await adapter.check());
      expect(socketsTo(port)).toBe(0);
      await expectNoReconnect(port, 400);
      expect(await backends(observer, name)).toEqual([]);
    } finally {
      await kit.close();
      await observer.end();
    }
  }, 15_000);
});
