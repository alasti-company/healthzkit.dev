import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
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
import { sqsV3Adapter } from "../src/v3.ts";

const emptyBacklog = { visible: 0, notVisible: 0, delayed: 0 };

// The suite creates queues and reads their attributes. It never sends, receives, or deletes.
async function createQueue(): Promise<string> {
  const client = new SQSClient(localstackConfig({ requestTimeout: 5_000 }));
  try {
    const { QueueUrl } = await client.send(
      new CreateQueueCommand({ QueueName: marker("healthzkit-sqs") }),
    );
    if (!QueueUrl) throw new Error("CreateQueue returned no QueueUrl");
    return QueueUrl;
  } finally {
    client.destroy();
  }
}

function missingQueue(queueUrl: string): string {
  return `${queueUrl.slice(0, queueUrl.lastIndexOf("/"))}/${marker("healthzkit-missing")}`;
}

function recordCommands(client: SQSClient): string[] {
  const commands: string[] = [];
  client.middlewareStack.add(
    (next, context) => (args) => {
      commands.push(context.commandName ?? "unknown");
      return next(args);
    },
    { step: "initialize", name: "healthzkitRecordCommands" },
  );
  return commands;
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "sqs v3 real-service integration",
  () => {
    it("reads a created queue, fails a missing queue, and leaves a supplied client open", async () => {
      const queueUrl = await createQueue();
      const proxy = await holdingProxy(servicePort("LOCALSTACK"));
      const client = new SQSClient(localstackConfig({ port: proxy.port }));
      const commands = recordCommands(client);
      const adapter = sqsV3Adapter({ client, queueUrl });
      const failing = sqsV3Adapter({ client, queueUrl: missingQueue(queueUrl) });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 3; index++) {
          expect(await adapter.check()).toMatchObject({
            status: "ok",
            metadata: { approximateBacklog: emptyBacklog },
          });
        }
        const failure = await failing.check();
        expect(failure.status).toBe("fail");
        expect(failure.error).toMatchObject({ name: "QueueDoesNotExist" });
        expect((await adapter.check()).status).toBe("ok");
        const accepted = proxy.acceptedConnections();
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        const after = await client.send(
          new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ["QueueArn"] }),
        );
        expect(after.Attributes?.QueueArn).toMatch(/^arn:aws:sqs:us-east-1:/);
        expect(new Set(commands)).toEqual(new Set(["GetQueueAttributesCommand"]));
        expect(proxy.acceptedConnections()).toBe(accepted);
        expect(proxy.openConnections()).toBeGreaterThan(0);
      } finally {
        await kit.close();
        client.destroy();
        await waitFor(() => proxy.openConnections() === 0, 2_000);
        await proxy.close();
      }
    }, 15_000);

    it("destroys an owned client after a missing-queue failure", async () => {
      const queueUrl = await createQueue();
      const proxy = await holdingProxy(servicePort("LOCALSTACK"));
      const owned = (url: string) =>
        sqsV3Adapter({ config: localstackConfig({ port: proxy.port }), queueUrl: url });
      const failing = owned(missingQueue(queueUrl));
      const adapter = owned(queueUrl);
      const kit = readinessKit(adapter);
      try {
        const failed = await failing.check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({ name: "QueueDoesNotExist" });
        await failing.dispose!();
        await waitFor(() => proxy.openConnections() === 0, 2_000);
        expect((await adapter.check()).status).toBe("ok");
        expect(proxy.openConnections()).toBeGreaterThan(0);
        await closeTwice(kit);
        await waitFor(() => proxy.openConnections() === 0, 2_000);
        assertDisposed(await adapter.check());
      } finally {
        await kit.close();
        await proxy.close();
      }
    }, 15_000);

    it("aborts an in-flight GetQueueAttributes and keeps the supplied client usable", async () => {
      const queueUrl = await createQueue();
      const proxy = await holdingProxy(servicePort("LOCALSTACK"));
      // A five-second request timeout cannot close the socket before the abort bound below.
      const client = new SQSClient(localstackConfig({ port: proxy.port, requestTimeout: 5_000 }));
      const adapter = sqsV3Adapter({ client, queueUrl });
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
