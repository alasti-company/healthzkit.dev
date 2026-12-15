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

type ForceClosable = {
  destroy?: () => void;
  disconnect?: () => unknown;
};

const closingClients = new WeakMap<object, Promise<void>>();

// Redis 6 destroy() is the hard close. Redis 4 has no destroy(); disconnect()
// returns a promise, clears the open flag, and stops the reconnect loop.
// One shared promise lets the pre-wait call and cleanup observe the same close.
function forceClose(client: ForceClosable): Promise<void> {
  const existing = closingClients.get(client);
  if (existing) return existing;
  const closed = (async () => {
    try {
      if (typeof client.destroy === "function") {
        client.destroy();
        return;
      }
      await client.disconnect?.();
    } catch {
      // Already closed.
    }
  })();
  closingClients.set(client, closed);
  return closed;
}

export function nodeRedisAdapter(options: NodeRedisAdapterOptions): HealthAdapter {
  let internalClient: ReturnType<(typeof import("redis"))["createClient"]> | null = null;
  let connectInFlight = false;
  let shuttingDown = false;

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
        if (shuttingDown) throw new Error("Adapter is disposed");
        const client = createClient({
          url: options.connectionString,
          ...options.redisOptions,
        });
        // Connection failures are check results. node-redis throws if this
        // event has no listener, including while a refused connect is retrying.
        // The listener does not end the client's reconnect strategy.
        client.on("error", () => {});

        internalClient = client;
        if (shuttingDown) {
          void forceClose(client);
          throw new Error("Adapter is disposed");
        }
      }
      if (!internalClient.isOpen) {
        connectInFlight = true;
        try {
          await internalClient.connect();
        } finally {
          connectInFlight = false;
        }
      }
      if (shuttingDown) throw new Error("Adapter is disposed");

      return internalClient;
    }

    if ("client" in options && options.client !== undefined) {
      const client = options.client;
      if (!client.isOpen) await client.connect();
      return client;
    }

    throw new Error("nodeRedisAdapter: provide a non-empty connectionString or a client");
  }

  const adapter = withDisposal(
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
            ? (options.metadata as MetadataFn<NodeRedisClient>)(client, context?.signal)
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
      const client = internalClient;
      if (!client) return;
      // quit() needs a ready socket. A refused connect stays open while it retries,
      // and QUIT would leave that retry loop running.
      if (client.isReady) {
        try {
          await client.quit();
          return;
        } catch {
          // The socket can drop between the ready check and QUIT.
        }
      }
      await forceClose(client);
    },
  );

  // withDisposal runs cleanup only after the in-flight check settles. connect()
  // stays pending while node-redis retries, so close has to stop that client
  // before waiting or kit.close() never reaches cleanup. Waiting for disconnect()
  // here can deadlock that wait; cleanup awaits the same promise.
  const finish = adapter.dispose.bind(adapter);
  let closingDispose: Promise<void> | undefined;
  adapter.dispose = () => {
    shuttingDown = true;
    closingDispose ??= (() => {
      const client = internalClient;
      const urgent = client && connectInFlight && !client.isReady ? forceClose(client) : undefined;
      const finished = finish();
      return urgent ? Promise.all([finished, urgent]).then(() => undefined) : finished;
    })();
    return closingDispose;
  };
  return adapter;
}
