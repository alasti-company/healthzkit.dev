import { withDisposal } from "@healthzkit/shared";
import type { Pool, PoolClient, ClientBase } from "pg";
import { buildResult, buildErrorResult, DEFAULT_QUERY } from "./shared.ts";
import {
  type BaseCockroachOptions,
  type HealthAdapter,
  type AdapterResult,
  type MetadataFn,
} from "./shared.ts";

export interface CockroachPgAdapterOptionsWithClient extends BaseCockroachOptions<ClientBase> {
  client: Pool | PoolClient | ClientBase;
  connectionString?: never;
  pgOption?: never;
}

export interface CockroachPgAdapterOptionsWithConfig extends BaseCockroachOptions<ClientBase> {
  connectionString: string;
  pgOption?: Omit<ConstructorParameters<typeof Pool>[0], "connectionString">;
  client?: never;
}

export type CockroachPgAdapterOptions =
  | CockroachPgAdapterOptionsWithClient
  | CockroachPgAdapterOptionsWithConfig;

export function cockroachPgAdapter(options: CockroachPgAdapterOptions): HealthAdapter {
  let internalPool: Pool | null = null;

  async function getClient(): Promise<{
    client: ClientBase;
    release: () => void;
  }> {
    if ("connectionString" in options) {
      if ("client" in options) {
        throw new Error("cockroachPgAdapter accepts either connectionString or client, not both");
      }

      if (!options.connectionString) {
        throw new Error("cockroachPgAdapter connectionString must be a non-empty string");
      }

      const { Pool } = await import("pg");

      if (!internalPool) {
        internalPool = new Pool({
          connectionString: options.connectionString,
          max: 1,
          ...options.pgOption,
        });
      }

      const poolClient: PoolClient = await internalPool.connect();
      return { client: poolClient, release: () => poolClient.release() };
    }

    if ("client" in options) {
      const suppliedClient = options.client;

      // Pool-specific properties avoid class identity checks across pg installations.
      // Direct clients also expose connect(), so that method alone cannot identify a pool.
      if (
        suppliedClient &&
        !("release" in suppliedClient) &&
        "totalCount" in suppliedClient &&
        typeof suppliedClient.totalCount === "number" &&
        "idleCount" in suppliedClient &&
        typeof suppliedClient.idleCount === "number" &&
        "waitingCount" in suppliedClient &&
        typeof suppliedClient.waitingCount === "number" &&
        typeof suppliedClient.connect === "function"
      ) {
        const poolClient: PoolClient = await suppliedClient.connect();
        return { client: poolClient, release: () => poolClient.release() };
      }

      return { client: suppliedClient as ClientBase, release: () => {} };
    }

    throw new Error("cockroachPgAdapter requires either connectionString or client");
  }

  return withDisposal(
    {
      async check(context): Promise<AdapterResult> {
        let release: () => void = () => {};

        try {
          const start = Date.now();
          const { client, release: releaseClient } = await getClient();
          release = releaseClient;

          await client.query(options.query ?? DEFAULT_QUERY);
          const latencyMs = Date.now() - start;

          const metadataResult = options.metadata
            ? await (options.metadata as MetadataFn<ClientBase>)(client, context?.signal)
            : undefined;
          const metadata =
            metadataResult instanceof Promise ? await metadataResult : metadataResult;

          return buildResult(latencyMs, metadata);
        } catch (error) {
          return buildErrorResult(error);
        } finally {
          release();
        }
      },
    },
    async () => {
      await internalPool?.end();
    },
  );
}
