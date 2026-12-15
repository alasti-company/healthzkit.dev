import { withDisposal } from "@healthzkit/shared";
import type { Redis, RedisOptions } from "iovalkey";
import {
  buildErrorResult,
  buildResult,
  DEFAULT_COMMAND,
  type BaseValkeyOptions,
} from "./shared.ts";
import type { AdapterResult, HealthAdapter, MetadataFn } from "./shared.ts";

export interface IoValkeyAdapterOptionsWithClient extends BaseValkeyOptions<Redis> {
  client: Redis;
  connectionString?: never;
  options?: never;
}

export interface IoValkeyAdapterOptionsWithConnectionString extends BaseValkeyOptions<Redis> {
  connectionString: string;
  options?: RedisOptions;
  client?: never;
}

export type IoValkeyAdapterOptions =
  | IoValkeyAdapterOptionsWithClient
  | IoValkeyAdapterOptionsWithConnectionString;

export function iovalkeyAdapter(options: IoValkeyAdapterOptions): HealthAdapter {
  let internalClient: Redis | null = null;

  let ownedInit: ReturnType<typeof resolveClient> | undefined;
  function getClient(): ReturnType<typeof resolveClient> {
    if (options.client) return resolveClient();
    ownedInit ??= resolveClient().catch((error: unknown) => {
      ownedInit = undefined;
      throw error;
    });
    return ownedInit;
  }

  async function resolveClient(): Promise<Redis> {
    if ("connectionString" in options && options.connectionString) {
      if (!internalClient) {
        const { Redis } = await import("iovalkey");
        internalClient = new Redis(options.connectionString, {
          maxRetriesPerRequest: 1,
          enableReadyCheck: false,
          ...options.options,
        });
      }

      return internalClient;
    }

    if ("client" in options && options.client !== undefined) {
      return options.client;
    }

    throw new Error("iovalkeyAdapter: provide a non-empty connectionString or a client");
  }

  return withDisposal(
    {
      async check(context): Promise<AdapterResult> {
        try {
          const [command, ...args] = (options.command ?? DEFAULT_COMMAND).trim().split(/\s+/);
          if (!command) {
            throw new Error("iovalkeyAdapter: command must not be empty");
          }

          const client = await getClient();
          const start = Date.now();

          await client.call(command, ...args);
          const latencyMs = Date.now() - start;

          const metadataResult = options.metadata
            ? (options.metadata as MetadataFn<Redis>)(client, context?.signal)
            : undefined;
          const metadata =
            metadataResult instanceof Promise ? await metadataResult : metadataResult;

          return buildResult(latencyMs, metadata);
        } catch (error) {
          return buildErrorResult(error);
        }
      },
    },
    async () => {
      internalClient?.disconnect();
    },
  );
}
