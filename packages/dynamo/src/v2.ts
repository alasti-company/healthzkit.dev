import type AWS from "aws-sdk";
import type { BaseDynamoOptions, MetadataFn } from "./shared.ts";
import type { HealthAdapter, AdapterResult } from "./shared.ts";
import { buildResult, buildErrorResult } from "./shared.ts";

type DynamoDB = AWS.DynamoDB;

/** @deprecated Use `DynamoV3AdapterOptions` with an AWS SDK v3 `DynamoDBClient`. */
export interface DynamoV2AdapterOptionsWithClient extends BaseDynamoOptions<DynamoDB> {
  client: DynamoDB;
  config?: never;
}

/** @deprecated Use `DynamoV3AdapterOptions` with AWS SDK v3 client configuration. */
export interface DynamoV2AdapterOptionsWithConfig extends BaseDynamoOptions<DynamoDB> {
  config?: AWS.DynamoDB.ClientConfiguration;
  client?: never;
}

/** @deprecated Use `DynamoV3AdapterOptions` with AWS SDK v3. */
export type DynamoV2AdapterOptions =
  | DynamoV2AdapterOptionsWithClient
  | DynamoV2AdapterOptionsWithConfig;

/** @deprecated Use `dynamoV3Adapter` with AWS SDK v3 (`@aws-sdk/client-dynamodb`). */
export function dynamoV2Adapter(options: DynamoV2AdapterOptions): HealthAdapter {
  let internalClient: DynamoDB | null = null;

  async function getClient(): Promise<DynamoDB> {
    if (!("client" in options) || !options.client) {
      if (!internalClient) {
        const { default: AWS } = await import("aws-sdk");
        internalClient = new AWS.DynamoDB(options.config ?? {});
      }

      return internalClient;
    }

    return options.client;
  }

  return {
    async check(context): Promise<AdapterResult> {
      try {
        context?.signal.throwIfAborted();
        const client = await getClient();
        const start = Date.now();

        context?.signal.throwIfAborted();
        let request: AWS.Request<AWS.DynamoDB.ListTablesOutput, AWS.AWSError> | undefined;
        const abort = () => {
          request?.abort();
        };
        await new Promise<void>((resolve, reject) => {
          request = client.listTables({ Limit: 1 }, (error) => {
            if (error) reject(error);
            else resolve();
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
          ? (options.metadata as MetadataFn<DynamoDB>)(client)
          : undefined;
        const metadata = metadataResult instanceof Promise ? await metadataResult : metadataResult;
        context?.signal.throwIfAborted();

        return buildResult(latencyMs, metadata);
      } catch (error) {
        return buildErrorResult(context?.signal.aborted ? context.signal.reason : error);
      }
    },
  };
}
