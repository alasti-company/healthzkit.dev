import { describe, expect, test } from "vite-plus/test";
import { s3V3Adapter } from "../src/index.ts";

describe("package entry (src/index.ts)", () => {
  test("re-exports the s3 adapter", async () => {
    const entry = await import("../src/index.ts");
    const v3Mod = await import("../src/v3.ts");

    expect(entry.s3V3Adapter).toBe(v3Mod.s3V3Adapter);
  });

  test("the adapter is usable from the barrel", async () => {
    const v3 = s3V3Adapter({
      client: {
        send: async () => ({ Buckets: [] }),
      } as never,
    });
    expect((await v3.check()).status).toBe("ok");
  });
});
