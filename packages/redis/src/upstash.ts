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
  let Redis: typeof UpstashRedis | undefined;
  const owned = "url" in options && Boolean(options.url);

  async function getClient(signal: AbortSignal | undefined): Promise<UpstashRedis> {
    if ("url" in options && options.url) {
      Redis ??= (await import("@upstash/redis")).Redis;
      // A client-level signal applies to every request on that client, and
      // auto-pipelining batches concurrent commands into one request. Each signalled
      // check gets its own client. The function form makes an abort reject with the
      // reason; a plain signal turns it into a fake "Aborted" response.
      if (signal) {
        return new Redis({ url: options.url, token: options.token, signal: () => signal });
      }
      internalClient ??= new Redis({ url: options.url, token: options.token });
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
      try {
        signal?.throwIfAborted();
        const client = await getClient(signal);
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
      }
    },
  };
}
