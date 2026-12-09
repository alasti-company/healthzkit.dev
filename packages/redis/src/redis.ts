import { withDisposal } from "@healthzkit/shared";
import type { RedisClientOptions } from "redis";
import {
  type BaseRedisOptions,
  type HealthAdapter,
  type AdapterResult,
  DEFAULT_COMMAND,
  type MetadataFn,
  buildResult,
  buildErrorResult,
} from "./shared.ts";

// Keep the public client contract compatible with Redis 4, 5 and 6. Their
// RedisClientType generics and exported RESP types differ between major versions.
// Redis 4 cancels one queued command through `signal`. Redis 5 and 6 use `abortSignal`.
interface NodeRedisCommandOptions {
  abortSignal?: AbortSignal;
  signal?: AbortSignal;
}

interface NodeRedisClient {
  readonly isOpen: boolean;
  connect(): Promise<unknown>;
  sendCommand(args: string[], options?: NodeRedisCommandOptions): Promise<unknown>;
}

export interface NodeRedisAdapterOptionsWithClient extends BaseRedisOptions<NodeRedisClient> {
  client: NodeRedisClient;
  connectionString?: never;
  redisOptions?: never;
}

export interface NodeRedisAdapterOptionsWithConnectionString extends BaseRedisOptions<NodeRedisClient> {
  connectionString: string;
  redisOptions?: RedisClientOptions;
  client?: never;
}

export type NodeRedisAdapterOptions =
  | NodeRedisAdapterOptionsWithClient
  | NodeRedisAdapterOptionsWithConnectionString;

export function nodeRedisAdapter(options: NodeRedisAdapterOptions): HealthAdapter {
  let internalClient: ReturnType<(typeof import("redis"))["createClient"]> | null = null;

  let ownedInit: ReturnType<typeof resolveClient> | undefined;
  function getClient(): ReturnType<typeof resolveClient> {
    if (options.client) return resolveClient();
    ownedInit ??= resolveClient().finally(() => {
      ownedInit = undefined;
    });
    return ownedInit;
  }

  async function resolveClient(): Promise<NodeRedisClient> {
    if ("connectionString" in options && options.connectionString) {
      if (!internalClient) {
        const { createClient } = await import("redis");
        const client = createClient({
          url: options.connectionString,
          ...options.redisOptions,
        });

        internalClient = client;
      }
      if (!internalClient.isOpen) await internalClient.connect();

      return internalClient;
    }

    if ("client" in options && options.client !== undefined) {
      const client = options.client;
      if (!client.isOpen) await client.connect();
      return client;
    }

    throw new Error("nodeRedisAdapter: provide a non-empty connectionString or a client");
  }

  return withDisposal(
    {
      async check(context): Promise<AdapterResult> {
        try {
          context?.signal.throwIfAborted();
          const client = await getClient();
          const start = Date.now();

          const args = (options.command ?? DEFAULT_COMMAND).split(" ");
          context?.signal.throwIfAborted();
          // Each supported major reads one option name and ignores the other.
          await (context?.signal
            ? client.sendCommand(args, {
                abortSignal: context.signal,
                signal: context.signal,
              })
            : client.sendCommand(args));
          context?.signal.throwIfAborted();
          const latencyMs = Date.now() - start;

          const metadataResult = options.metadata
            ? (options.metadata as MetadataFn<NodeRedisClient>)(client)
            : undefined;
          const metadata =
            metadataResult instanceof Promise ? await metadataResult : metadataResult;
          context?.signal.throwIfAborted();

          return buildResult(latencyMs, metadata);
        } catch (error) {
          return buildErrorResult(context?.signal.aborted ? context.signal.reason : error);
        }
      },
    },
    async () => {
      if (internalClient?.isOpen) await internalClient.quit();
    },
  );
}
