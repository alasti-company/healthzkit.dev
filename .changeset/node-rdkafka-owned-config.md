---
"@healthzkit/kafka": patch
---

`nodeRdKafkaAdapter` with `config` now works under plain Node ESM. Node exposes only `Consumer` as a named export of the CommonJS `node-rdkafka` package, so every adapter-owned check failed with a `... is not a constructor` TypeError outside bundlers and Vitest; the adapter now reads `Producer` from the module's default export. The owned producer's connect and metadata requests use a 5000 ms `timeout` instead of node-rdkafka's 30 s default, which ignores librdkafka socket settings, an owned check returns as soon as its check signal aborts (the connect or metadata request it leaves running ends within that bound, and `kit.close()` waits for it before disconnecting), and concurrent checks share one connect attempt, so a refused connect no longer leaves a second check pending forever. `kit.close()` no longer rejects with "Producer not connected" when the owned producer never connected. Supplied clients behave as before.
