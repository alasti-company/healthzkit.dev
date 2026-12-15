import { describe, expect, expectTypeOf, test } from "vite-plus/test";
import type { MetadataFn } from "../src/index.ts";

interface Client {
  readonly name: string;
}

describe("MetadataFn", () => {
  test("a legacy one-argument hook still typechecks and runs", async () => {
    const legacy = (client: Client) => ({ name: client.name });
    const hook: MetadataFn<Client> = legacy;
    expectTypeOf(legacy).toExtend<MetadataFn<Client>>();
    const signal = AbortSignal.abort();
    expect(await hook({ name: "primary" }, signal)).toEqual({ name: "primary" });
    expect(await hook({ name: "primary" })).toEqual({ name: "primary" });
  });

  test("a two-argument hook receives an optional AbortSignal", () => {
    const hook: MetadataFn<Client> = (_client, signal) => ({ aborted: signal?.aborted ?? false });
    expectTypeOf<Parameters<MetadataFn<Client>>>().toEqualTypeOf<
      [client: Client, signal?: AbortSignal]
    >();
    expect(hook({ name: "primary" }, AbortSignal.abort())).toEqual({ aborted: true });
  });
});
