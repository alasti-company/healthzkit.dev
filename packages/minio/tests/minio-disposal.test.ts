import { Agent as HttpAgent } from "node:http";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { minioAdapter } from "../src/minio.ts";

afterEach(() => {
  vi.doUnmock("minio");
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("minioAdapter disposal", () => {
  function fixture() {
    const resource = { listBuckets: vi.fn().mockResolvedValue([]) };
    const construct = vi.fn(function () {
      return resource;
    });
    vi.doMock("minio", () => ({ Client: construct }));
    return { construct };
  }

  const config = { endPoint: "localhost", port: 9000, useSSL: false } as const;

  test("destroys one owned agent after concurrent checks, exactly once", async () => {
    const { construct } = fixture();
    const destroy = vi.spyOn(HttpAgent.prototype, "destroy");
    const adapter = minioAdapter({ config });
    const results = await Promise.all([adapter.check(), adapter.check()]);
    expect(results.map((result) => result.status)).toEqual(["ok", "ok"]);
    const closing = adapter.dispose!();
    expect(adapter.dispose!()).toBe(closing);
    await closing;
    await adapter.dispose!();
    expect(construct).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    expect((await adapter.check()).status).toBe("fail");
  });

  test("does not destroy a caller-supplied agent", async () => {
    fixture();
    const agent = new HttpAgent();
    const destroy = vi.spyOn(agent, "destroy");
    const adapter = minioAdapter({ config: { ...config, transportAgent: agent } });
    try {
      expect((await adapter.check()).status).toBe("ok");
      await adapter.dispose!();
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      agent.destroy();
    }
  });

  test("never creates an agent for a supplied client", async () => {
    const { construct } = fixture();
    const destroy = vi.spyOn(HttpAgent.prototype, "destroy");
    const adapter = minioAdapter({ client: { listBuckets: async () => [] } } as never);
    expect((await adapter.check()).status).toBe("ok");
    await adapter.dispose!();
    expect(construct).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  test("does not initialize an unused resource during disposal", async () => {
    const { construct } = fixture();
    const destroy = vi.spyOn(HttpAgent.prototype, "destroy");
    await minioAdapter({ config }).dispose!();
    expect(construct).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });
});
