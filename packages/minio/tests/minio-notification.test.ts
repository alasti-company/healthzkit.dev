import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { describe, expect, test } from "vite-plus/test";
import * as minioEsm from "minio";

const minioCjs = createRequire(import.meta.url)("minio") as typeof minioEsm;

const payload = [
  '{"Records":[{"eventName":"s3:ObjectCreated:Put","s3":{"object":{"key":"a.txt"}}}',
  ']}\n{"Records":null}\n',
  '{"Records":[{"eventName":"s3:ObjectRemoved:Delete","s3":{"object":{"key":"b.txt"}}},',
  '{"eventName":"s3:ObjectCreated:Copy","s3":{"object":{"key":"c.txt"}}}]}\n',
];

function listen(minio: typeof minioEsm) {
  const client = new minio.Client({
    endPoint: "localhost",
    port: 9000,
    useSSL: false,
    accessKey: "minioadmin",
    secretKey: "minioadmin",
  });
  const requests: unknown[] = [];
  Object.assign(client, {
    makeRequestAsync: async (options: unknown) => {
      requests.push(options);
      return requests.length === 1 ? Readable.from(payload) : new Promise(() => {});
    },
  });
  const poller = client.listenBucketNotification("bucket", "", "", ["s3:ObjectCreated:*"]);
  const records = new Promise<unknown[]>((resolve, reject) => {
    const received: unknown[] = [];
    poller.on("error", reject);
    poller.on("notification", (record) => {
      received.push(record);
      if (received.length === 3) {
        poller.stop();
        resolve(received);
      }
    });
  });
  return { records, requests };
}

describe.each([
  ["ESM", minioEsm],
  ["CommonJS", minioCjs],
])("patched minio %s notification parser", (_format, minio) => {
  test("emits each record from a chunked JSONL notification stream", async () => {
    const { records, requests } = listen(minio);

    await expect(records).resolves.toEqual([
      { eventName: "s3:ObjectCreated:Put", s3: { object: { key: "a.txt" } } },
      { eventName: "s3:ObjectRemoved:Delete", s3: { object: { key: "b.txt" } } },
      { eventName: "s3:ObjectCreated:Copy", s3: { object: { key: "c.txt" } } },
    ]);
    expect(requests[0]).toEqual({
      method: "GET",
      bucketName: "bucket",
      query: "events=s3%3AObjectCreated%3A%2A",
    });
  });
});
