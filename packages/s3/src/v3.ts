import { withDisposal } from "@healthzkit/shared";
import type { S3Client, S3ClientConfig, ListBucketsCommandOutput } from "@aws-sdk/client-s3";
import type { BaseS3Options, MetadataFn } from "./shared.ts";
import type { HealthAdapter, AdapterResult } from "./shared.ts";
import { buildResult, buildErrorResult } from "./shared.ts";

export interface S3V3AdapterOptionsWithClient extends BaseS3Options<S3Client> {
  client: S3Client;
  config?: never;
}

export interface S3V3AdapterOptionsWithConfig extends BaseS3Options<S3Client> {
  /** Disposal destroys the configured handler and its agents. Pass a client to retain ownership. */
  config?: S3ClientConfig;
  client?: never;
}

export type S3V3AdapterOptions = S3V3AdapterOptionsWithClient | S3V3AdapterOptionsWithConfig;

export function s3V3Adapter(options: S3V3AdapterOptions): HealthAdapter {
  let internalClient: S3Client | null = null;

  let ownedInit: ReturnType<typeof resolveClient> | undefined;
  function getClient(): ReturnType<typeof resolveClient> {
    if (options.client) return resolveClient();
    ownedInit ??= resolveClient().catch((error: unknown) => {
      ownedInit = undefined;
      throw error;
    });
    return ownedInit;
  }

  async function resolveClient(): Promise<S3Client> {
    if ("client" in options && options.client) {
      return options.client;
    }

    if (!internalClient) {
      const { S3Client } = await import("@aws-sdk/client-s3");
      internalClient = new S3Client(options.config ?? {});
    }

    return internalClient;
  }

  return withDisposal(
    {
      async check(context): Promise<AdapterResult> {
        try {
          context?.signal.throwIfAborted();
          const client = await getClient();
          const start = Date.now();

          const { ListBucketsCommand } = await import("@aws-sdk/client-s3");
          context?.signal.throwIfAborted();
          const response: ListBucketsCommandOutput = await client.send(new ListBucketsCommand({}), {
            abortSignal: context?.signal,
          });
          context?.signal.throwIfAborted();
          const latencyMs = Date.now() - start;

          const metadataResult = options.metadata
            ? (options.metadata as MetadataFn<S3Client>)(client, context?.signal)
            : undefined;
          const metadata =
            metadataResult instanceof Promise ? await metadataResult : metadataResult;
          context?.signal.throwIfAborted();
          const bucketCount = response.Buckets?.length ?? 0;

          return buildResult(latencyMs, { ...metadata, bucketCount });
        } catch (error) {
          return buildErrorResult(context?.signal.aborted ? context.signal.reason : error);
        }
      },
    },
    async () => {
      internalClient?.destroy();
    },
  );
}
