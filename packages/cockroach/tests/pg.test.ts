import { createRequire } from "node:module";
import { sep } from "node:path";
import { describe, expect, test, vi } from "vite-plus/test";
import type { ClientBase } from "pg";
import { Client, Pool } from "pg";
import { cockroachPgAdapter } from "../src/pg.ts";

function loadSeparatePg(): typeof import("pg") {
  const require = createRequire(import.meta.url);
  const isPgModule = (id: string) =>
    id.includes(`${sep}node_modules${sep}pg${sep}`) ||
    id.includes(`${sep}node_modules${sep}pg-pool${sep}`);
  const saved = Object.entries(require.cache).filter(([id]) => isPgModule(id));
  for (const [id] of saved) delete require.cache[id];
  try {
    return require("pg") as typeof import("pg");
  } finally {
    for (const id of Object.keys(require.cache)) {
      if (isPgModule(id)) delete require.cache[id];
    }
    for (const [id, mod] of saved) require.cache[id] = mod;
  }
}

const SeparatePg = loadSeparatePg();

describe("src/pg.ts", () => {
  test("runs default query on a direct client and returns ok with latency metadata", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = { query } as unknown as ClientBase;
    const adapter = cockroachPgAdapter({ client });
    const result = await adapter.check();
    expect(result.status).toBe("ok");
    expect(query).toHaveBeenCalledWith("SELECT 1");
    expect(result.metadata?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test("uses custom query string", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = { query } as unknown as ClientBase;
    const adapter = cockroachPgAdapter({ client, query: "SELECT current_database()" });
    await adapter.check();
    expect(query).toHaveBeenCalledWith("SELECT current_database()");
  });

  test("connects via pool and releases client in finally", async () => {
    const inner = {
      query: vi.fn().mockResolvedValue({ rows: [] }),
      release: vi.fn(),
    };
    const connect = vi.fn().mockResolvedValue(inner);
    const pool = Object.assign(new Pool(), { connect });
    const adapter = cockroachPgAdapter({ client: pool });
    const result = await adapter.check();
    expect(result.status).toBe("ok");
    expect(connect).toHaveBeenCalledOnce();
    expect(inner.release).toHaveBeenCalledOnce();
  });

  test("acquires and releases clients from a pool loaded by a separate pg module instance", async () => {
    const inner = {
      query: vi.fn().mockResolvedValue({ rows: [] }),
      release: vi.fn(),
    };
    const pool = new SeparatePg.Pool();
    const connect = vi.spyOn(pool, "connect").mockImplementation(vi.fn().mockResolvedValue(inner));
    const query = vi
      .spyOn(pool, "query")
      .mockImplementation(vi.fn().mockResolvedValue({ rows: [] }));
    const end = vi.spyOn(pool, "end");
    const metadata = vi.fn(async (client: ClientBase) => {
      expect(client).toBe(inner);
      expect(inner.release).not.toHaveBeenCalled();
      return { cluster: "regional" };
    });
    const adapter = cockroachPgAdapter({ client: pool, metadata });

    expect(SeparatePg.Pool).not.toBe(Pool);
    expect(pool).not.toBeInstanceOf(Pool);
    const result = await adapter.check();
    await adapter.dispose!();

    expect(result.status).toBe("ok");
    expect(result.metadata).toMatchObject({ cluster: "regional" });
    expect(connect).toHaveBeenCalledOnce();
    expect(query).not.toHaveBeenCalled();
    expect(inner.query).toHaveBeenCalledWith("SELECT 1");
    expect(metadata).toHaveBeenCalledOnce();
    expect(inner.release).toHaveBeenCalledOnce();
    expect(end).not.toHaveBeenCalled();
  });

  test.each([
    { kind: "direct client", PgClient: Client },
    { kind: "separate-module direct client", PgClient: SeparatePg.Client },
    { kind: "supplied pool client", PgClient: Client, release: true },
    { kind: "separate-module supplied pool client", PgClient: SeparatePg.Client, release: true },
    { kind: "direct client with totalCount", PgClient: Client, counters: "partial" },
    { kind: "pool client with pool counters", PgClient: Client, release: true, counters: "all" },
  ])(
    "runs repeated checks on a connected $kind without connecting, releasing, or ending it",
    async ({ PgClient, release: isPoolClient, counters }) => {
      const release = vi.fn();
      const client = new PgClient();
      if (isPoolClient) Object.assign(client, { release });
      if (counters === "partial") Object.assign(client, { totalCount: 0 });
      if (counters === "all")
        Object.assign(client, { totalCount: 0, idleCount: 0, waitingCount: 0 });
      const connect = vi
        .spyOn(client, "connect")
        .mockRejectedValue(
          new Error("Client has already been connected. You cannot reuse a client."),
        );
      const query = vi
        .spyOn(client, "query")
        .mockImplementation(vi.fn().mockResolvedValue({ rows: [] }));
      const end = vi.spyOn(client, "end");
      const adapter = cockroachPgAdapter({ client });

      for (let i = 0; i < 2; i++) {
        const result = await adapter.check();
        expect(result.status).toBe("ok");
      }
      await adapter.dispose!();

      expect(query).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledWith("SELECT 1");
      expect(connect).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(end).not.toHaveBeenCalled();
    },
  );

  test("returns fail when query rejects", async () => {
    const query = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const client = { query } as unknown as ClientBase;
    const adapter = cockroachPgAdapter({ client });
    const result = await adapter.check();
    expect(result.status).toBe("fail");
    expect((result.error as Error).message).toBe("ECONNREFUSED");
  });

  test("returns fail when connectionString is empty", async () => {
    const adapter = cockroachPgAdapter({ connectionString: "" });
    const result = await adapter.check();
    expect(result.status).toBe("fail");
    expect((result.error as Error).message).toBe(
      "cockroachPgAdapter connectionString must be a non-empty string",
    );
  });

  test("returns fail when both connectionString and client are provided", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const adapter = cockroachPgAdapter({
      connectionString: "postgres://localhost/db",
      client: { query } as unknown as ClientBase,
    } as unknown as Parameters<typeof cockroachPgAdapter>[0]);
    const result = await adapter.check();
    expect(result.status).toBe("fail");
    expect((result.error as Error).message).toBe(
      "cockroachPgAdapter accepts either connectionString or client, not both",
    );
    expect(query).not.toHaveBeenCalled();
  });

  test("includes metadata from optional metadata hook", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = { query } as unknown as ClientBase;
    const adapter = cockroachPgAdapter({
      client,
      metadata: async (c) => {
        expect(c).toBe(client);
        return { cluster: "regional" };
      },
    });
    const result = await adapter.check();
    expect(result.status).toBe("ok");
    expect(result.metadata).toMatchObject({ cluster: "regional", latencyMs: expect.any(Number) });
  });

  test("passes the check signal to the metadata hook", async () => {
    const context = { signal: new AbortController().signal };
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = { query } as unknown as ClientBase;
    const adapter = cockroachPgAdapter({
      client,
      metadata: async (c, signal) => {
        expect(signal).toBe(context.signal);
        expect(c).toBe(client);
        return { cluster: "regional" };
      },
    });
    const result = await adapter.check(context);
    expect(result.status).toBe("ok");
    expect(result.metadata).toMatchObject({ cluster: "regional", latencyMs: expect.any(Number) });
  });
});
