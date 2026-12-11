import { describe, expect, test } from "vite-plus/test";
import { dynamoV3Adapter } from "../src/index.ts";

describe("package entry (src/index.ts)", () => {
  test("re-exports the dynamo adapter", async () => {
    const entry = await import("../src/index.ts");
    const v3Mod = await import("../src/v3.ts");

    expect(entry.dynamoV3Adapter).toBe(v3Mod.dynamoV3Adapter);
  });

  test("the adapter is usable from the barrel", async () => {
    const v3 = dynamoV3Adapter({
      client: {
        send: async () => ({}),
      } as never,
    });
    expect((await v3.check()).status).toBe("ok");
  });
});
