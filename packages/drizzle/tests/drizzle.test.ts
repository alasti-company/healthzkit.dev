import { describe, expect, test, vi } from "vite-plus/test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { LibSQLDatabase } from "drizzle-orm/libsql/driver-core";
import { LibSQLSession } from "drizzle-orm/libsql/session";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import { drizzleAdapter } from "../src/drizzle.ts";
import { detectDriver } from "../src/extract.ts";

function mockPgDb() {
  const execute = vi.fn(async () => ({}));
  const client = { query: vi.fn(), totalCount: 3 };
  return {
    execute,
    session: { client, query: {} },
  };
}

function mockMysqlDb() {
  const execute = vi.fn(async () => ({}));
  const client = { execute: vi.fn() };
  return {
    execute,
    session: { client, execute: {} },
  };
}

function mockSqliteSyncDb() {
  const run = vi.fn();
  const client = { prepare: vi.fn() };
  return {
    run,
    session: { client, run: {} },
  };
}

function mockSqliteAsyncDb() {
  const run = vi.fn(async () => []);
  const client = { prepare: vi.fn() };
  return {
    run,
    session: { client, syncRun: {} },
  };
}

function libsqlDb(execute: (statement: unknown) => Promise<unknown>) {
  const dialect = new SQLiteAsyncDialect();
  const session = new LibSQLSession<Record<string, never>, Record<string, never>>(
    { execute } as never,
    dialect,
    undefined,
    {},
    undefined,
  );
  return new LibSQLDatabase<Record<string, never>>("async", dialect, session, undefined);
}

describe("drizzleAdapter", () => {
  test("pg: runs default query via execute and returns ok", async () => {
    const db = mockPgDb();
    const result = await drizzleAdapter({ db: db as never }).check();

    expect(result.status).toBe("ok");
    expect(db.execute).toHaveBeenCalledWith("SELECT 1");
    expect(result.metadata?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test("pg: uses custom query", async () => {
    const db = mockPgDb();
    await drizzleAdapter({ db: db as never, query: "SELECT 2" }).check();

    expect(db.execute).toHaveBeenCalledWith("SELECT 2");
  });

  test("pg: driver override bypasses mysql session markers", async () => {
    const db = mockPgDb();
    (db.session as { execute?: unknown }).execute = {};
    await drizzleAdapter({ db: db as never, driver: "pg" }).check();

    expect(db.execute).toHaveBeenCalledWith("SELECT 1");
  });

  test("mysql: runs query via execute", async () => {
    const db = mockMysqlDb();
    const result = await drizzleAdapter({ db: db as never }).check();

    expect(result.status).toBe("ok");
    expect(db.execute).toHaveBeenCalledWith("SELECT 1");
  });

  test("sqlite sync: runs query via run and returns ok", async () => {
    const db = mockSqliteSyncDb();
    const result = await drizzleAdapter({ db: db as never }).check();

    expect(result.status).toBe("ok");
    expect(db.run).toHaveBeenCalledWith("SELECT 1");
  });

  test("sqlite async: awaits run when it returns a promise", async () => {
    const db = mockSqliteAsyncDb();
    const result = await drizzleAdapter({ db: db as never }).check();

    expect(result.status).toBe("ok");
    expect(db.run).toHaveBeenCalledWith("SELECT 1");
  });

  test("libsql: detects SQLite and executes the probe without a driver override", async () => {
    const execute = vi.fn(async () => ({ rows: [] }));
    const db = libsqlDb(execute);

    expect(detectDriver(db)).toBe("sqlite");

    const result = await drizzleAdapter({ db }).check();

    expect(execute).toHaveBeenCalledExactlyOnceWith({ sql: "SELECT 1", args: [] });
    expect(result.status).toBe("ok");
  });

  test("libsql: reports a failed probe without a driver override", async () => {
    const error = new Error("database unavailable");
    const execute = vi.fn(async () => {
      throw error;
    });
    const db = libsqlDb(execute);

    const result = await drizzleAdapter({ db }).check();

    expect(execute).toHaveBeenCalledExactlyOnceWith({ sql: "SELECT 1", args: [] });
    expect(result.status).toBe("fail");
    expect(result.error).toMatchObject({ cause: error });
  });

  test("sqlite async: executes a real Drizzle lazy query before returning ok", async () => {
    const execute = vi.fn(async () => ({ rows: [] }));
    const db = drizzle(execute);

    const result = await drizzleAdapter({ db, driver: "sqlite" }).check();

    expect(execute).toHaveBeenCalledExactlyOnceWith("SELECT 1", [], "run");
    expect(result.status).toBe("ok");
  });

  test("sqlite async: reports a rejected lazy query", async () => {
    const error = new Error("database unavailable");
    const execute = vi.fn(async () => {
      throw error;
    });
    const db = drizzle(execute);

    const result = await drizzleAdapter({ db, driver: "sqlite" }).check();

    expect(execute).toHaveBeenCalledExactlyOnceWith("SELECT 1", [], "run");
    expect(result.status).toBe("fail");
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error).toMatchObject({ cause: error });
  });

  test("unknown driver: returns fail without running a probe", async () => {
    const execute = vi.fn(async () => ({}));
    const db = { execute, session: { client: {} } };
    const result = await drizzleAdapter({ db: db as never }).check();

    expect(result.status).toBe("fail");
    expect((result.error as Error).message).toBe(
      'Unknown Drizzle driver: unknown. Pass driver: "pg", "mysql", or "sqlite" explicitly.',
    );
    expect(execute).not.toHaveBeenCalled();
  });

  test("returns fail when the probe throws", async () => {
    const db = {
      execute: vi.fn(async () => {
        throw new Error("connection refused");
      }),
      session: { client: {}, query: {} },
    };
    const result = await drizzleAdapter({ db: db as never }).check();

    expect(result.status).toBe("fail");
    expect((result.error as Error).message).toBe("connection refused");
  });

  test("includes sync metadata from underlying client", async () => {
    const db = mockPgDb();
    const result = await drizzleAdapter({
      db: db as never,
      metadata: (client) => ({ totalCount: (client as { totalCount: number }).totalCount }),
    }).check();

    expect(result.status).toBe("ok");
    expect(result.metadata?.totalCount).toBe(3);
    expect(result.metadata?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test("passes the check signal to the metadata hook", async () => {
    const context = { signal: new AbortController().signal };
    const db = mockPgDb();
    const metadata = vi.fn((_client: unknown, _signal?: AbortSignal) => ({ pool: "primary" }));
    const result = await drizzleAdapter({ db: db as never, metadata }).check(context);

    expect(result.status).toBe("ok");
    expect(result.metadata?.pool).toBe("primary");
    expect(metadata.mock.calls[0]![0]).toBe(db.session.client);
    expect(metadata.mock.calls[0]![1]).toBe(context.signal);
  });

  test("includes async metadata from underlying client", async () => {
    const db = mockPgDb();
    const result = await drizzleAdapter({
      db: db as never,
      metadata: async (client) => ({
        totalCount: (client as { totalCount: number }).totalCount,
      }),
    }).check();

    expect(result.status).toBe("ok");
    expect(result.metadata?.totalCount).toBe(3);
  });

  test("skips metadata when session client is missing", async () => {
    const execute = vi.fn(async () => ({}));
    const metadata = vi.fn(() => ({ extra: true }));
    const db = { execute, session: {} };

    const result = await drizzleAdapter({
      db: db as never,
      driver: "pg",
      metadata,
    }).check();

    expect(result.status).toBe("ok");
    expect(metadata).not.toHaveBeenCalled();
    expect(result.metadata?.extra).toBeUndefined();
    expect(result.metadata?.latencyMs).toBeGreaterThanOrEqual(0);
  });
});
