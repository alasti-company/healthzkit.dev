import { withDisposal } from "@healthzkit/shared";
import type { Sql, TransactionSql } from "postgres";
import {
  buildErrorResult,
  buildResult,
  type AdapterResult,
  type BasePostgresOptions,
  type HealthAdapter,
  type MetadataFn,
} from "./shared.ts";

const DEFAULT_QUERY = "SELECT 1";

export interface PostgresJsAdapterOptionsWithClient extends BasePostgresOptions<Sql> {
  client: Sql | TransactionSql;
  connectionString?: never;
}

export interface PostgresJsAdapterOptionsWithConnectionString extends BasePostgresOptions<Sql> {
  connectionString: string;
  client?: never;
}

export type PostgresJsAdapterOptions =
  | PostgresJsAdapterOptionsWithClient
  | PostgresJsAdapterOptionsWithConnectionString;

export function postgresJsAdapter(options: PostgresJsAdapterOptions): HealthAdapter {
  let internalSql: Sql | null = null;

  async function getSql(): Promise<Sql> {
    if ("connectionString" in options && options.connectionString) {
      const postgres = await import("postgres");
      const sql = postgres.default ?? postgres;

      if (!internalSql) {
        internalSql = sql(options.connectionString, { max: 1 });
      }

      return internalSql;
    }

    return options.client as Sql;
  }

  return withDisposal(
    {
      async check(context): Promise<AdapterResult> {
        try {
          const sql = await getSql();
          const start = Date.now();

          const query = sql.unsafe(options.query ?? DEFAULT_QUERY);
          const signal = context?.signal;
          // Only postgres.js 4.x exposes per-query signals. Leave shared clients alone.
          if (
            sql === internalSql &&
            signal &&
            "signal" in query &&
            typeof query.signal === "function"
          ) {
            try {
              await query.signal(signal);
            } catch (error) {
              return buildErrorResult(signal.aborted ? signal.reason : error);
            }
          } else {
            await query;
          }
          const latencyMs = Date.now() - start;

          const metadataResult = options.metadata
            ? (options.metadata as MetadataFn<Sql>)(sql, context?.signal)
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
      await internalSql?.end();
    },
  );
}
