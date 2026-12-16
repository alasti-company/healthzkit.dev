import { withDisposal } from "@healthzkit/shared";
import type {
  Producer as RdProducer,
  KafkaConsumer as RdConsumer,
  ProducerGlobalConfig,
  LibrdKafkaError,
  MetadataOptions,
} from "node-rdkafka";
import type { BaseKafkaOptions, MetadataFn } from "./shared.ts";
import type { HealthAdapter, AdapterResult } from "./shared.ts";
import { buildResult, buildErrorResult } from "./shared.ts";

type RdKafkaClient = RdProducer | RdConsumer;

export interface NodeRdKafkaOptionsWithClient extends BaseKafkaOptions<RdKafkaClient> {
  client: RdKafkaClient;
  config?: never;
}

export interface NodeRdKafkaOptionsWithConfig extends BaseKafkaOptions<RdKafkaClient> {
  config: ProducerGlobalConfig;
  client?: never;
}

export type NodeRdKafkaAdapterOptions = NodeRdKafkaOptionsWithClient | NodeRdKafkaOptionsWithConfig;

/**
 * node-rdkafka's connect and metadata calls wait 30 s by default and ignore
 * librdkafka socket settings, so bound the adapter-owned client to the core's
 * default check deadline.
 */
const OWNED_TIMEOUT_MS = 5_000;

function fetchMetadata(client: RdKafkaClient, options: MetadataOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    client.getMetadata(options, (err: LibrdKafkaError | undefined) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function untilAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function connect(client: RdKafkaClient, options: MetadataOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    client.connect(options, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export function nodeRdKafkaAdapter(options: NodeRdKafkaAdapterOptions): HealthAdapter {
  const supplied = "client" in options && Boolean(options.client);
  const metadataOptions: MetadataOptions = supplied ? {} : { timeout: OWNED_TIMEOUT_MS };
  let internalClient: RdProducer | null = null;
  let initPromise: Promise<RdProducer> | null = null;
  let connecting: Promise<void> | null = null;
  const running = new Set<Promise<void>>();

  async function getClient(): Promise<RdKafkaClient> {
    if ("client" in options && options.client) {
      return options.client;
    }

    if (internalClient) {
      return internalClient;
    }

    if (!initPromise) {
      initPromise = (async () => {
        try {
          // node-rdkafka is CommonJS whose named exports Node cannot detect,
          // so read the constructor from module.exports.
          const { default: rdkafka } = await import("node-rdkafka");
          internalClient = new rdkafka.Producer(options.config);
          return internalClient;
        } finally {
          initPromise = null;
        }
      })();
    }

    return initPromise;
  }

  // An aborted owned check settles at once; the request it leaves running is bounded by
  // OWNED_TIMEOUT_MS, and cleanup waits for it before deciding whether to disconnect.
  function ownedRequest(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    running.add(work);
    void work.then(
      () => running.delete(work),
      () => running.delete(work),
    );
    return untilAborted(work, signal);
  }

  function ensureConnected(client: RdKafkaClient, signal: AbortSignal | undefined): Promise<void> {
    if (supplied) return connect(client, metadataOptions);
    // Concurrent connects on one client wait for "ready", which never fires on failure.
    connecting ??= connect(client, metadataOptions).finally(() => {
      connecting = null;
    });
    return ownedRequest(connecting, signal);
  }

  return withDisposal(
    {
      async check(context): Promise<AdapterResult> {
        const signal = supplied ? undefined : context?.signal;
        try {
          signal?.throwIfAborted();
          const client = await getClient();
          const start = Date.now();

          if (!client.isConnected()) await ensureConnected(client, signal);
          const metadataRequest = fetchMetadata(client, metadataOptions);
          await (supplied ? metadataRequest : ownedRequest(metadataRequest, signal));

          const latencyMs = Date.now() - start;
          const metadataResult = options.metadata
            ? (options.metadata as MetadataFn<RdKafkaClient>)(client, context?.signal)
            : undefined;
          const metadata =
            metadataResult instanceof Promise ? await metadataResult : metadataResult;

          return buildResult(latencyMs, metadata);
        } catch (error) {
          return buildErrorResult(signal?.aborted ? signal.reason : error);
        }
      },
    },
    async () => {
      await Promise.allSettled(running);
      const client = internalClient;
      // A producer that never connected (or already dropped its connection) has nothing to release.
      if (!client?.isConnected()) return;
      await new Promise<void>((resolve, reject) => {
        client.disconnect((error) => (error ? reject(error) : resolve()));
      });
    },
  );
}
