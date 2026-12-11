import type AWS from "aws-sdk";
import type { BaseS3Options, MetadataFn } from "./shared.ts";
import type { HealthAdapter, AdapterResult } from "./shared.ts";
import { buildResult, buildErrorResult } from "./shared.ts";

type S3V2 = AWS.S3;

/** @deprecated Use `S3V3AdapterOptions` with an AWS SDK v3 `S3Client`. */
export interface S3V2AdapterOptionsWithClient extends BaseS3Options<S3V2> {
  client: S3V2;
  config?: never;
}

/** @deprecated Use `S3V3AdapterOptions` with AWS SDK v3 client configuration. */
export interface S3V2AdapterOptionsWithConfig extends BaseS3Options<S3V2> {
  config?: AWS.S3.ClientConfiguration;
  client?: never;
}

/** @deprecated Use `S3V3AdapterOptions` with AWS SDK v3. */
export type S3V2AdapterOptions = S3V2AdapterOptionsWithClient | S3V2AdapterOptionsWithConfig;

/** @deprecated Use `s3V3Adapter` with AWS SDK v3 (`@aws-sdk/client-s3`). */
export function s3V2Adapter(options: S3V2AdapterOptions): HealthAdapter {
  let internalClient: S3V2 | null = null;

  async function getClient(): Promise<S3V2> {
    if ("client" in options && options.client) {
      return options.client;
    }

    if (!internalClient) {
      const { default: AWS } = await import("aws-sdk");
      internalClient = new AWS.S3(options.config ?? {});
    }

    return internalClient;
  }

  return {
    async check(context): Promise<AdapterResult> {
      try {
        context?.signal.throwIfAborted();
        const client = await getClient();
        const start = Date.now();

        context?.signal.throwIfAborted();
        let request: AWS.Request<AWS.S3.ListBucketsOutput, AWS.AWSError> | undefined;
        const abort = () => {
          request?.abort();
        };
        const response = await new Promise<AWS.S3.ListBucketsOutput>((resolve, reject) => {
          request = client.listBuckets((error, data) => {
            if (error) reject(error);
            else resolve(data);
          });
          context?.signal.addEventListener("abort", abort, { once: true });
          // A custom client may abort the signal while creating the request.
          if (context?.signal.aborted) abort();
        }).finally(() => {
          context?.signal.removeEventListener("abort", abort);
        });

        context?.signal.throwIfAborted();
        const latencyMs = Date.now() - start;

        const metadataResult = options.metadata
          ? (options.metadata as MetadataFn<S3V2>)(client)
          : undefined;
        const metadata = metadataResult instanceof Promise ? await metadataResult : metadataResult;
        context?.signal.throwIfAborted();
        const bucketCount = response.Buckets?.length ?? 0;

        return buildResult(latencyMs, { ...metadata, bucketCount });
      } catch (error) {
        return buildErrorResult(context?.signal.aborted ? context.signal.reason : error);
      }
    },
  };
}
