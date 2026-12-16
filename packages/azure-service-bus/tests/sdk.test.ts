import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { ServiceBusAdministrationClient } from "@azure/service-bus";
import { createHealthKit } from "healthzkit";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { azureServiceBusAdapter } from "../src/index.ts";

const queueXml = `<?xml version="1.0" encoding="utf-8"?><entry xmlns="http://www.w3.org/2005/Atom"><id>http://127.0.0.1/orders</id><title type="text">orders</title><content type="application/xml"><QueueDescription xmlns="http://schemas.microsoft.com/netservices/2010/10/servicebus/connect"><SizeInBytes>0</SizeInBytes><MessageCount>15</MessageCount><CreatedAt>2026-01-01T00:00:00Z</CreatedAt><UpdatedAt>2026-01-01T00:00:00Z</UpdatedAt><AccessedAt>2026-01-01T00:00:00Z</AccessedAt><CountDetails xmlns:d2p1="http://schemas.microsoft.com/netservices/2011/06/servicebus"><d2p1:ActiveMessageCount>10</d2p1:ActiveMessageCount><d2p1:DeadLetterMessageCount>2</d2p1:DeadLetterMessageCount><d2p1:ScheduledMessageCount>3</d2p1:ScheduledMessageCount></CountDetails></QueueDescription></content></entry>`;
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** Plain-HTTP management endpoint reached through the SDK's real Node transport. */
async function managementEndpoint(
  handler: (request: IncomingMessage, response: ServerResponse) => void = (_request, response) => {
    response.setHeader("content-type", "application/atom+xml");
    response.end(queueXml);
  },
) {
  const open = new Set<Socket>();
  let connections = 0;
  const server = createServer(handler);
  servers.push(server);
  server.on("connection", (socket) => {
    connections++;
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    connectionString: `Endpoint=sb://127.0.0.1:${port};SharedAccessKeyName=manage;SharedAccessKey=a2V5;UseDevelopmentEmulator=true`,
    open,
    connections: () => connections,
  };
}

test.each(["owned", "supplied"])(
  "an aborted %s-client check reports the signal's reason, not the SDK AbortError",
  async (ownership) => {
    let received!: () => void;
    const requested = new Promise<void>((resolve) => (received = resolve));
    const endpoint = await managementEndpoint(() => received());
    const adapter = azureServiceBusAdapter(
      ownership === "owned"
        ? { connectionString: endpoint.connectionString, queueName: "orders" }
        : {
            client: new ServiceBusAdministrationClient(endpoint.connectionString, {
              retryOptions: { maxRetries: 0 },
            }),
            queueName: "orders",
          },
    );
    const controller = new AbortController();
    const reason = new Error("readiness check cancelled by caller");
    const result = adapter.check({ signal: controller.signal });
    await requested;
    controller.abort(reason);
    expect(await result).toMatchObject({ status: "fail" });
    expect((await result).error).toBe(reason);
  },
);

test("an owned client leaves no open connection after kit.close()", async () => {
  const endpoint = await managementEndpoint();
  const kit = createHealthKit({
    checks: [
      {
        name: "queue",
        type: ["readiness"],
        adapter: azureServiceBusAdapter({
          connectionString: endpoint.connectionString,
          queueName: "orders",
        }),
      },
    ],
  });
  expect((await kit.checkReadiness()).status).toBe("ok");
  expect(endpoint.open.size).toBe(1);
  await kit.close();
  await vi.waitFor(() => expect(endpoint.open.size).toBe(0), { timeout: 1_000 });
});

test("a supplied client keeps its connection and still works after kit.close()", async () => {
  const endpoint = await managementEndpoint();
  const client = new ServiceBusAdministrationClient(endpoint.connectionString, {
    retryOptions: { maxRetries: 0 },
  });
  const policies = client.pipeline.getOrderedPolicies();
  const adapter = azureServiceBusAdapter({ client, queueName: "orders" });
  expect("dispose" in adapter).toBe(false);
  const kit = createHealthKit({
    checks: [{ name: "queue", type: ["readiness"], adapter }],
  });
  expect((await kit.checkReadiness()).status).toBe("ok");
  await kit.close();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(endpoint.open.size).toBe(1);
  expect(client.pipeline.getOrderedPolicies()).toEqual(policies);
  expect(await client.getQueueRuntimeProperties("orders")).toMatchObject({
    activeMessageCount: 10,
    deadLetterMessageCount: 2,
  });
  expect(endpoint.connections()).toBe(1);
});

test("real SDK forwards the abort signal through the management HTTP pipeline", async () => {
  const sendRequest = vi.fn(
    async (request: {
      url: string;
      abortSignal?: {
        aborted: boolean;
        addEventListener: (name: "abort", listener: () => void) => void;
      };
    }) => {
      expect(request.url).toContain("/orders?api-version=");
      expect(request.abortSignal).toBeDefined();
      return new Promise<never>((_resolve, reject) => {
        request.abortSignal!.addEventListener("abort", () =>
          reject(new Error("HTTP request aborted")),
        );
      });
    },
  );
  const client = new ServiceBusAdministrationClient(
    "Endpoint=sb://example.servicebus.windows.net/;SharedAccessKeyName=manage;SharedAccessKey=a2V5",
    { retryOptions: { maxRetries: 0 } },
  );
  client.pipeline.addPolicy({ name: "test-transport", sendRequest });
  const result = await azureServiceBusAdapter({
    client,
    queueName: "orders",
    operationTimeoutMs: 50,
  }).check();
  expect(result.status).toBe("fail");
  expect(sendRequest, String(result.error)).toHaveBeenCalledOnce();
  expect(sendRequest.mock.calls[0]![0].abortSignal?.aborted).toBe(true);
});
