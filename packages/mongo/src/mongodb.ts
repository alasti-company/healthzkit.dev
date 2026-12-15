import { withDisposal } from "@healthzkit/shared";
import type { MongoClient, MongoClientOptions } from "mongodb";
import {
  type BaseMongoOptions,
  type HealthAdapter,
  type AdapterResult,
  type MetadataFn,
  buildResult,
  buildErrorResult,
} from "./shared.ts";

export interface MongoDbAdapterOptionsWithClient extends BaseMongoOptions<MongoClient> {
  client: MongoClient;
  connectionString?: never;
  mongoOptions?: never;
}

export interface MongoDbAdapterOptionsWithConnectionString extends BaseMongoOptions<MongoClient> {
  connectionString: string;
  mongoOptions?: MongoClientOptions;
  client?: never;
}

export type MongoDbAdapterOptions =
  | MongoDbAdapterOptionsWithClient
  | MongoDbAdapterOptionsWithConnectionString;

export type MongoDbAdapter = HealthAdapter & {
  close(): Promise<void>;
};

export function mongodbAdapter(options: MongoDbAdapterOptions): MongoDbAdapter {
  let internalClient: MongoClient | null = null;
  let ownedConnectPromise: Promise<MongoClient> | null = null;
  let injectedConnectPromise: Promise<void> | null = null;

  let resetting: Promise<void> | undefined;
  function closeOwnedClient(): Promise<void> {
    if (resetting) return resetting;
    resetting = (async () => {
      await ownedConnectPromise?.catch(() => {});
      const client = internalClient;
      await client?.close();
      internalClient = null;
      ownedConnectPromise = null;
    })().finally(() => {
      resetting = undefined;
    });
    return resetting;
  }

  async function getOwnedClient(
    connectionString: string,
    mongoOptions?: MongoClientOptions,
  ): Promise<MongoClient> {
    ownedConnectPromise ??= (async () => {
      const { MongoClient } = await import("mongodb");
      const client = internalClient ?? new MongoClient(connectionString, mongoOptions);
      internalClient = client;
      await client.connect();
      return client;
    })().catch((error) => {
      ownedConnectPromise = null;
      throw error;
    });

    return ownedConnectPromise;
  }

  async function getClient(): Promise<MongoClient> {
    if (resetting) await resetting;
    if ("connectionString" in options && options.connectionString) {
      return getOwnedClient(options.connectionString, options.mongoOptions);
    }

    if ("client" in options && options.client) {
      injectedConnectPromise ??= options.client
        .connect()
        .then(() => undefined)
        .catch((error) => {
          injectedConnectPromise = null;
          throw error;
        });
      await injectedConnectPromise;
      return options.client;
    }

    throw new Error("mongoAdapter: provide a non-empty connectionString or a client");
  }

  return withDisposal(
    {
      async check(context): Promise<AdapterResult> {
        try {
          context?.signal.throwIfAborted();
          const client = await getClient();
          const start = Date.now();

          context?.signal.throwIfAborted();
          await (context?.signal
            ? client.db("admin").command({ ping: 1 }, { signal: context.signal })
            : client.db("admin").command({ ping: 1 }));
          context?.signal.throwIfAborted();
          const latencyMs = Date.now() - start;

          const metadataResult = options.metadata
            ? (options.metadata as MetadataFn<MongoClient>)(client, context?.signal)
            : undefined;
          const metadata =
            metadataResult instanceof Promise ? await metadataResult : metadataResult;
          context?.signal.throwIfAborted();

          return buildResult(latencyMs, metadata);
        } catch (error) {
          return buildErrorResult(context?.signal.aborted ? context.signal.reason : error);
        }
      },

      close: closeOwnedClient,
    },
    closeOwnedClient,
  );
}
