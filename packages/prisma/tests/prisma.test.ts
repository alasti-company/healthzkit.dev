import { describe, expect, test, vi } from "vite-plus/test";
import { prismaAdapter } from "../src/prisma.ts";

function mockPrismaClient(
  overrides: {
    $connect?: () => Promise<void>;
    $queryRawUnsafe?: (query: string) => Promise<unknown>;
  } = {},
) {
  const $connect = vi.fn(overrides.$connect ?? (async () => undefined));
  const $queryRawUnsafe = vi.fn(overrides.$queryRawUnsafe ?? (async () => []));
  return { $connect, $queryRawUnsafe };
}

describe("prismaAdapter", () => {
  test("connects, runs default query, and returns ok with latency metadata", async () => {
    const client = mockPrismaClient();
    const result = await prismaAdapter({ client: client as never }).check();

    expect(result.status).toBe("ok");
    expect(client.$connect).toHaveBeenCalledOnce();
    expect(client.$queryRawUnsafe).toHaveBeenCalledWith("SELECT 1");
    expect(result.metadata?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test("uses custom query when provided", async () => {
    const client = mockPrismaClient();
    await prismaAdapter({ client: client as never, query: "SELECT current_database()" }).check();

    expect(client.$queryRawUnsafe).toHaveBeenCalledWith("SELECT current_database()");
  });

  test("returns fail when $connect rejects", async () => {
    const client = mockPrismaClient({
      $connect: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const result = await prismaAdapter({ client: client as never }).check();

    expect(result.status).toBe("fail");
    expect((result.error as Error).message).toBe("ECONNREFUSED");
    expect(client.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  test("returns fail when $queryRawUnsafe rejects", async () => {
    const client = mockPrismaClient({
      $queryRawUnsafe: async () => {
        throw new Error("permission denied");
      },
    });
    const result = await prismaAdapter({ client: client as never }).check();

    expect(result.status).toBe("fail");
    expect((result.error as Error).message).toBe("permission denied");
  });

  test("includes sync metadata from the client", async () => {
    const client = { ...mockPrismaClient(), schema: "public" };
    const result = await prismaAdapter({
      client: client as never,
      metadata: (c) => ({ schema: (c as unknown as { schema: string }).schema }),
    }).check();

    expect(result.status).toBe("ok");
    expect(result.metadata?.schema).toBe("public");
    expect(result.metadata?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test("includes async metadata from the client", async () => {
    const client = { ...mockPrismaClient(), schema: "public" };
    const result = await prismaAdapter({
      client: client as never,
      metadata: async (c) => ({ schema: (c as unknown as { schema: string }).schema }),
    }).check();

    expect(result.status).toBe("ok");
    expect(result.metadata?.schema).toBe("public");
  });

  test("passes the check signal to the metadata hook", async () => {
    const context = { signal: new AbortController().signal };
    const metadata = vi.fn((_client: unknown, _signal?: AbortSignal) => ({ schema: "public" }));
    const result = await prismaAdapter({ client: mockPrismaClient() as never, metadata }).check(
      context,
    );

    expect(result.status).toBe("ok");
    expect(metadata).toHaveBeenCalledOnce();
    expect(metadata.mock.calls[0]![1]).toBe(context.signal);
  });

  test("an already-aborted signal leaves the metadata object intact", async () => {
    const signal = AbortSignal.abort(new Error("deadline"));
    const returned = Object.freeze({ schema: "public", replica: { lag: 0 } });
    const metadata = vi.fn((_client: unknown, _signal?: AbortSignal) => returned);
    const result = await prismaAdapter({ client: mockPrismaClient() as never, metadata }).check({
      signal,
    });

    expect(metadata.mock.calls[0]![1]).toBe(signal);
    expect(result.status).toBe("ok");
    expect(result.metadata).toEqual({ ...returned, latencyMs: expect.any(Number) });
    expect(result.metadata?.replica).toBe(returned.replica);
  });

  test("calls a legacy one-argument hook without a context", async () => {
    const metadata = vi.fn((_client: unknown) => ({ schema: "public" }));
    const result = await prismaAdapter({ client: mockPrismaClient() as never, metadata }).check();

    expect(result.metadata?.schema).toBe("public");
    expect(metadata.mock.calls[0] as unknown[]).toEqual([expect.anything(), undefined]);
  });
});
