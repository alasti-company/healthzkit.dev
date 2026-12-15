import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ScanCommand,
} from "@aws-sdk/client-dynamodb";
import { describe, expect, it } from "vite-plus/test";
import {
  assertDisposed,
  closeTwice,
  holdingProxy,
  marker,
  readinessKit,
  servicePort,
  waitFor,
  within,
} from "../../../tools/shared/test-support/integration.ts";
import { localstackConfig } from "../../../tools/shared/test-support/localstack.ts";
import { dynamoV3Adapter } from "../src/v3.ts";

async function createTable(): Promise<string> {
  const table = marker("healthzkit-dynamo");
  const client = new DynamoDBClient(localstackConfig({ requestTimeout: 5_000 }));
  try {
    await client.send(
      new CreateTableCommand({
        TableName: table,
        AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }],
        KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
        BillingMode: "PAY_PER_REQUEST",
      }),
    );
    await waitFor(async () => {
      const { Table } = await client.send(new DescribeTableCommand({ TableName: table }));
      return Table?.TableStatus === "ACTIVE";
    }, 5_000);
  } finally {
    client.destroy();
  }
  return table;
}

async function readTable(client: DynamoDBClient, table: string, signal?: AbortSignal) {
  const { Table } = await client.send(new DescribeTableCommand({ TableName: table }), {
    abortSignal: signal,
  });
  const scanned = await client.send(new ScanCommand({ TableName: table, Limit: 1 }), {
    abortSignal: signal,
  });
  return { tableStatus: Table?.TableStatus, scanned: scanned.Count };
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "dynamo v3 real-service integration",
  () => {
    it("reads a created table, fails a missing table, and leaves a supplied client open", async () => {
      const table = await createTable();
      const proxy = await holdingProxy(servicePort("LOCALSTACK"));
      const client = new DynamoDBClient(localstackConfig({ port: proxy.port }));
      const adapter = dynamoV3Adapter({
        client,
        metadata: (resolved, signal) => readTable(resolved, table, signal),
      });
      const failing = dynamoV3Adapter({
        client,
        metadata: (resolved, signal) => readTable(resolved, marker("healthzkit-missing"), signal),
      });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 3; index++) {
          expect(await adapter.check()).toMatchObject({
            status: "ok",
            metadata: { tableStatus: "ACTIVE", scanned: 0 },
          });
        }
        const failure = await failing.check();
        expect(failure.status).toBe("fail");
        expect(failure.error).toMatchObject({ name: "ResourceNotFoundException" });
        expect((await adapter.check()).status).toBe("ok");
        const accepted = proxy.acceptedConnections();
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect(await readTable(client, table)).toEqual({ tableStatus: "ACTIVE", scanned: 0 });
        expect(proxy.acceptedConnections()).toBe(accepted);
        expect(proxy.openConnections()).toBeGreaterThan(0);
      } finally {
        await kit.close();
        client.destroy();
        await waitFor(() => proxy.openConnections() === 0, 2_000);
        await proxy.close();
      }
    }, 15_000);

    it("destroys an owned client after a missing-table failure", async () => {
      const table = await createTable();
      const proxy = await holdingProxy(servicePort("LOCALSTACK"));
      let target = marker("healthzkit-missing");
      const adapter = dynamoV3Adapter({
        config: localstackConfig({ port: proxy.port }),
        metadata: (client, signal) => readTable(client, target, signal),
      });
      const kit = readinessKit(adapter);
      try {
        const failed = await adapter.check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({ name: "ResourceNotFoundException" });
        target = table;
        expect(await adapter.check()).toMatchObject({
          status: "ok",
          metadata: { tableStatus: "ACTIVE" },
        });
        expect(proxy.openConnections()).toBeGreaterThan(0);
        await closeTwice(kit);
        await waitFor(() => proxy.openConnections() === 0, 2_000);
        assertDisposed(await adapter.check());
      } finally {
        await kit.close();
        await proxy.close();
      }
    }, 15_000);

    it("aborts an in-flight ListTables and keeps the supplied client usable", async () => {
      const proxy = await holdingProxy(servicePort("LOCALSTACK"));
      // A five-second request timeout cannot close the socket before the abort bound below.
      const client = new DynamoDBClient(
        localstackConfig({ port: proxy.port, requestTimeout: 5_000 }),
      );
      const adapter = dynamoV3Adapter({ client });
      try {
        expect((await adapter.check()).status).toBe("ok");
        const held = proxy.holdNextResponse();
        const controller = new AbortController();
        const pending = adapter.check({ signal: controller.signal });
        const connection = await held;
        const reason = new Error("caller canceled");
        controller.abort(reason);
        expect(await within(pending, 500)).toEqual({ status: "fail", error: reason });
        await waitFor(() => connection.clientClosed(), 500);
        expect((await adapter.check()).status).toBe("ok");
      } finally {
        client.destroy();
        await proxy.close();
      }
    }, 15_000);
  },
);
