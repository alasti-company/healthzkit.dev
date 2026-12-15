import {
  CreateBucketCommand,
  GetObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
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
import { s3V3Adapter } from "../src/v3.ts";

const key = "healthzkit-probe.txt";

function s3Config(options?: Parameters<typeof localstackConfig>[0]): S3ClientConfig {
  return { ...localstackConfig(options), forcePathStyle: true };
}

async function createBucket(): Promise<string> {
  const bucket = marker("healthzkit-s3");
  const client = new S3Client(s3Config({ requestTimeout: 5_000 }));
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: "ready" }));
  } finally {
    client.destroy();
  }
  return bucket;
}

async function readBucket(client: S3Client, bucket: string, signal?: AbortSignal) {
  const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket }), {
    abortSignal: signal,
  });
  const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
    abortSignal: signal,
  });
  return {
    keys: listed.Contents?.map((entry) => entry.Key),
    body: await object.Body?.transformToString(),
  };
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "s3 v3 real-service integration",
  () => {
    it("reads a created bucket, fails a missing bucket, and leaves a supplied client open", async () => {
      const bucket = await createBucket();
      const proxy = await holdingProxy(servicePort("LOCALSTACK"));
      const client = new S3Client(s3Config({ port: proxy.port }));
      const adapter = s3V3Adapter({
        client,
        metadata: (resolved, signal) => readBucket(resolved, bucket, signal),
      });
      const failing = s3V3Adapter({
        client,
        metadata: (resolved, signal) => readBucket(resolved, marker("healthzkit-missing"), signal),
      });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 3; index++) {
          const result = await adapter.check();
          expect(result.status).toBe("ok");
          expect(result.metadata).toMatchObject({ keys: [key], body: "ready" });
          expect(result.metadata?.bucketCount).toBeGreaterThanOrEqual(1);
        }
        const failure = await failing.check();
        expect(failure.status).toBe("fail");
        expect(failure.error).toMatchObject({ name: "NoSuchBucket" });
        expect((await adapter.check()).status).toBe("ok");
        const accepted = proxy.acceptedConnections();
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        const after = await client.send(new ListBucketsCommand({}));
        expect(after.Buckets?.map((entry) => entry.Name)).toContain(bucket);
        expect(proxy.acceptedConnections()).toBe(accepted);
        expect(proxy.openConnections()).toBeGreaterThan(0);
      } finally {
        await kit.close();
        client.destroy();
        await waitFor(() => proxy.openConnections() === 0, 2_000);
        await proxy.close();
      }
    }, 15_000);

    it("destroys an owned client after a missing-bucket failure", async () => {
      const bucket = await createBucket();
      const proxy = await holdingProxy(servicePort("LOCALSTACK"));
      let target = marker("healthzkit-missing");
      const adapter = s3V3Adapter({
        config: s3Config({ port: proxy.port }),
        metadata: (client, signal) => readBucket(client, target, signal),
      });
      const kit = readinessKit(adapter);
      try {
        const failed = await adapter.check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({ name: "NoSuchBucket" });
        target = bucket;
        expect(await adapter.check()).toMatchObject({ status: "ok", metadata: { body: "ready" } });
        expect(proxy.openConnections()).toBeGreaterThan(0);
        await closeTwice(kit);
        await waitFor(() => proxy.openConnections() === 0, 2_000);
        assertDisposed(await adapter.check());
      } finally {
        await kit.close();
        await proxy.close();
      }
    }, 15_000);

    it("aborts an in-flight ListBuckets and keeps the supplied client usable", async () => {
      const proxy = await holdingProxy(servicePort("LOCALSTACK"));
      // A five-second request timeout cannot close the socket before the abort bound below.
      const client = new S3Client(s3Config({ port: proxy.port, requestTimeout: 5_000 }));
      const adapter = s3V3Adapter({ client });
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
