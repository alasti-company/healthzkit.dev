---
"@healthzkit/shared": minor
"@healthzkit/cockroach": minor
"@healthzkit/drizzle": minor
"@healthzkit/dynamo": minor
"@healthzkit/elasticsearch": minor
"@healthzkit/http": minor
"@healthzkit/kafka": minor
"@healthzkit/memcached": minor
"@healthzkit/minio": minor
"@healthzkit/mongo": minor
"@healthzkit/mysql": minor
"@healthzkit/postgres": minor
"@healthzkit/prisma": minor
"@healthzkit/rabbitmq": minor
"@healthzkit/redis": minor
"@healthzkit/s3": minor
"@healthzkit/sqlite": minor
"@healthzkit/sqs": minor
"@healthzkit/valkey": minor
---

Pass the check's `AbortSignal` to adapter `metadata` hooks as an optional second argument: `MetadataFn<TClient>` is now `(client, signal?) => metadata`, and the HTTP hook is `(response, signal?) => metadata`. The signal is the same object as `CheckContext.signal`, or `undefined` when `check()` runs without a context. Existing one-argument hooks keep working and still typecheck. Forward the signal only to driver calls that accept a per-operation abort; adapters do not cancel hook work themselves, do not close supplied clients, and merge the hook's returned metadata unchanged.
