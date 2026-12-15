import {
  type BaseRedisOptions,
  type HealthAdapter,
  type AdapterResult,
  DEFAULT_COMMAND,
  type MetadataFn,
  buildResult,
  buildErrorResult,
} from "./shared.ts";
import type { Redis as UpstashRedis } from "@upstash/redis";

export interface UpstashAdapterOptionsWithClient extends BaseRedisOptions<UpstashRedis> {
  client: UpstashRedis;
  url?: never;
  token?: never;
}

export interface UpstashAdapterOptionsWithCredentials extends BaseRedisOptions<UpstashRedis> {
  url: string;
  token: string;
  client?: never;
}

export type UpstashAdapterOptions =
  | UpstashAdapterOptionsWithClient
  | UpstashAdapterOptionsWithCredentials;

export function upstashAdapter(options: UpstashAdapterOptions): HealthAdapter {
  let internalClient: UpstashRedis | null = null;
  const owned = "url" in options && Boolean(options.url);
  // The owned client reads this on every request. A plain client `signal` turns an
  // abort into a fake "Aborted" response; the function form rejects with the reason.
  let currentSignal: AbortSignal | undefined;
  const unbounded = new AbortController().signal;

  async function getClient(): Promise<UpstashRedis> {
    if ("url" in options && options.url) {
      if (!internalClient) {
        const { Redis } = await import("@upstash/redis");
        internalClient = new Redis({
          url: options.url,
          token: options.token,
          signal: () => currentSignal ?? unbounded,
        });
      }

      return internalClient;
    }

    if ("client" in options && options.client !== undefined) {
      return options.client;
    }

    throw new Error("upstashAdapter: provide url and token, or a client");
  }

  return {
    async check(context): Promise<AdapterResult> {
      const signal = owned ? context?.signal : undefined;
      if (owned) currentSignal = signal;
      try {
        signal?.throwIfAborted();
        const client = await getClient();
        signal?.throwIfAborted();
        const start = Date.now();

        if (options.command && options.command !== DEFAULT_COMMAND) {
          const [cmd, ...args] = options.command.split(" ");
          await client.exec([cmd, ...args]);
        } else {
          await client.ping();
        }

        signal?.throwIfAborted();
        const latencyMs = Date.now() - start;

        const metadataResult = options.metadata
          ? (options.metadata as MetadataFn<UpstashRedis>)(client, context?.signal)
          : undefined;
        const metadata = metadataResult instanceof Promise ? await metadataResult : metadataResult;
        signal?.throwIfAborted();

        return buildResult(latencyMs, metadata);
      } catch (error) {
        return buildErrorResult(signal?.aborted ? signal.reason : error);
      } finally {
        if (owned && currentSignal === signal) currentSignal = undefined;
      }
    },
  };
}
