import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { withDisposal } from "@healthzkit/shared";
import type { Client, ClientOptions } from "minio";
import type { BaseMinioOptions, MetadataFn } from "./shared.ts";
import type { HealthAdapter, AdapterResult } from "./shared.ts";
import { buildResult, buildErrorResult } from "./shared.ts";

export interface MinioAdapterOptionsWithClient extends BaseMinioOptions<Client> {
  client: Client;
  config?: never;
}

export interface MinioAdapterOptionsWithConfig extends BaseMinioOptions<Client> {
  config: ClientOptions;
  client?: never;
}

export type MinioAdapterOptions = MinioAdapterOptionsWithClient | MinioAdapterOptionsWithConfig;

export function minioAdapter(options: MinioAdapterOptions): HealthAdapter {
  let internalClient: Client | null = null;
  let internalClientInit: Promise<Client> | null = null;
  let ownedAgent: HttpAgent | null = null;

  async function getClient(): Promise<Client> {
    if ("client" in options && options.client) {
      return options.client;
    }

    if (internalClient) {
      return internalClient;
    }

    if (!internalClientInit) {
      internalClientInit = (async () => {
        try {
          const { Client } = await import("minio");
          // The client falls back to the process-wide agent, which kit.close() must not destroy.
          const suppliedAgent = options.config.transportAgent;
          const useSSL = options.config.useSSL !== false;
          const agent =
            suppliedAgent ??
            (useSSL
              ? new HttpsAgent({ keepAlive: true, maxSockets: 1 })
              : new HttpAgent({ keepAlive: true, maxSockets: 1 }));
          try {
            const client = new Client({ ...options.config, transportAgent: agent });
            internalClient = client;
            if (suppliedAgent == null) ownedAgent = agent;
            return client;
          } catch (error) {
            if (suppliedAgent == null) agent.destroy();
            throw error;
          }
        } finally {
          internalClientInit = null;
        }
      })();
    }

    return internalClientInit;
  }

  return withDisposal(
    {
      async check(context): Promise<AdapterResult> {
        try {
          const client = await getClient();
          const start = Date.now();

          await client.listBuckets();
          const latencyMs = Date.now() - start;

          const metadataResult = options.metadata
            ? (options.metadata as MetadataFn<Client>)(client, context?.signal)
            : undefined;
          const metadata =
            metadataResult instanceof Promise ? await metadataResult : metadataResult;

          return buildResult(latencyMs, metadata);
        } catch (error) {
          return buildErrorResult(error);
        }
      },
    },
    () => {
      ownedAgent?.destroy();
      ownedAgent = null;
    },
  );
}
