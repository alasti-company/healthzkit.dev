# Real-service integration tests

These tests use disposable services, real driver connections, and the adapter source.
Ordinary `vp test` / `vp run -r test` runs skip them unless `HEALTHZKIT_INTEGRATION=1`.
Build first so workspace dependencies resolve. Docker Engine and Compose v2 with
`up --wait` support are required for the provided environment.

## Run locally

```bash
vp install
vp run -r build
# Always clean up, including partial startup and failed tests.
trap 'docker compose -f tools/integration/compose.yml down -v --remove-orphans --timeout 10' EXIT
docker compose -f tools/integration/compose.yml up -d --wait --wait-timeout 180
export HEALTHZKIT_POSTGRES_URL=postgres://healthzkit:healthzkit@127.0.0.1:55432/healthzkit
export HEALTHZKIT_COCKROACH_URL=postgres://healthzkit@127.0.0.1:56257/healthzkit
export HEALTHZKIT_REDIS_URL=redis://127.0.0.1:56379
export HEALTHZKIT_RABBITMQ_URL=amqp://healthzkit:healthzkit@127.0.0.1:55672
export HEALTHZKIT_KAFKA_URL=127.0.0.1:59092
export HEALTHZKIT_MYSQL_URL=mysql://healthzkit:healthzkit@127.0.0.1:53306/healthzkit
export HEALTHZKIT_MONGO_URL=mongodb://127.0.0.1:57017/healthzkit
export HEALTHZKIT_ELASTICSEARCH_URL=http://127.0.0.1:59200
export HEALTHZKIT_MEMCACHED_URL=127.0.0.1:51211
export HEALTHZKIT_MINIO_URL=http://healthzkit:healthzkit-secret@127.0.0.1:59000
export HEALTHZKIT_VALKEY_URL=redis://127.0.0.1:56380
export HEALTHZKIT_LOCALSTACK_URL='http://AKIAIOSFODNN7EXAMPLE:wJalrXUtnFEMI%2FK7MDENG%2FbPxRfiCYEXAMPLEKEY@127.0.0.1:54566'
vp run --no-cache test:integration
```

In PowerShell, assign environment variables with `$env:HEALTHZKIT_MYSQL_URL = 'mysql://...'`.
Use `try { docker compose -f tools/integration/compose.yml up -d --wait --wait-timeout 180; vp run --no-cache test:integration } finally { docker compose -f tools/integration/compose.yml down -v --remove-orphans --timeout 10 }`
for startup, execution and teardown.

To run a subset, start only its services and pass package names:

```bash
docker compose -f tools/integration/compose.yml up -d --wait --wait-timeout 180 rabbitmq kafka mysql mongo
vp run --no-cache test:integration rabbitmq kafka mysql mongo
```

The AWS SDK v3 suites share one LocalStack service:

```bash
docker compose -f tools/integration/compose.yml up -d --wait --wait-timeout 180 localstack
vp run --no-cache test:integration s3 sqs dynamo
```

The CockroachDB suite uses its own single-node service:

```bash
docker compose -f tools/integration/compose.yml up -d --wait --wait-timeout 180 cockroach
vp run --no-cache test:integration cockroach
```

The Node runner sets `HEALTHZKIT_INTEGRATION=1` on Windows and Unix, disables nested
task caching, runs each suite once, and imposes a three-minute process ceiling.
Use the outer `--no-cache` too so cached root tasks cannot suppress execution.
Only selected suites require their URLs. URLs may point to other **disposable**
services; Kafka uses `host:port`, not a URL scheme. Advertised Kafka listeners must
be reachable from the host running tests. Compose's external listener is fixed to
`127.0.0.1:59092`; the internal listener is used for container health checks.

## Coverage and versions

| Service image                          | Real driver coverage                     | Scenarios                                                                                                                                            |
| -------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres 17 Alpine                     | `pg` 8                                   | Repeated probes, SQL error, borrowed connection release, supplied pool survives `kit.close()`, owned pool closes, refused connection                 |
| CockroachDB v26.2.14 (single-node)     | `pg` 8 via `@healthzkit/cockroach`       | Repeated probes, SQL error, borrowed connection release, supplied pool survives `kit.close()`, owned pool closes, refused connection                 |
| Redis 7 Alpine                         | `ioredis` 5                              | Repeated probes, command error, supplied connection survives `kit.close()`, owned connection disconnects, refused connection stops reconnecting      |
| Redis 7 Alpine                         | BullMQ 6                                 | Empty and populated backlog counts, paused jobs count as waiting, supplied Queue survives `kit.close()`, closed Queue, and refused Redis connections |
| RabbitMQ 4.1 Alpine                    | `amqplib` 2, `amqp-connection-manager` 5 | Channel release, supplied connection survives `kit.close()`, owned connection closes, refused handshake, owned manager reconnect stops               |
| Apache Kafka 3.9.1 (single-node KRaft) | `kafkajs` 2                              | Repeated cluster probes, temporary admin release, invalid-topic broker error, supplied client survives `kit.close()`, refused connection             |
| MySQL 8.4                              | `mysql2` 3 promise pool                  | Repeated probes, borrowed connection release, SQL error, supplied pool survives `kit.close()`, owned pool closes, refused connection                 |
| MongoDB 8.0                            | `mongodb` 7, Mongoose 9                  | Repeated pings, borrowed connection release, server command error, supplied client survives `kit.close()`, owned client closes, refused connection   |
| Postgres 17 Alpine                     | `postgres` 4                             | Repeated probes, SQL error, cold-start abort and pool recovery, supplied client survives `kit.close()`, owned client closes, refused connection      |
| Redis 7 Alpine                         | `redis` 6                                | Repeated probes, command error, supplied connection survives `kit.close()`, owned connection quits, refused connection stops reconnecting            |
| Elasticsearch 9.2.4                    | `@elastic/elasticsearch` 9               | Repeated cluster health (green or yellow), missing-index error, supplied client survives `kit.close()`, owned client closes, refused connection      |
| Memcached 1.6 Alpine                   | `memcached` 2, `memjs` 1                 | Repeated probes, unknown-command error, supplied client survives `kit.close()`, owned client closes, refused connection                              |
| Silo `RELEASE.2026-12-07T07-00-00Z`    | `minio` 8                                | Repeated bucket lists, missing-bucket error, supplied client and agent survive `kit.close()`, owned agent is destroyed, refused connection           |
| Valkey 8 Alpine                        | `iovalkey` 0.4                           | Repeated probes, command error, supplied client survives `kit.close()`, owned client disconnects, refused connection stops reconnecting              |
| LocalStack 4.12 (community)            | `@aws-sdk/client-s3` 3                   | Repeated bucket lists with object list/get, missing-bucket error, in-flight abort, supplied client survives `kit.close()`, owned client destroyed    |
| LocalStack 4.12 (community)            | `@aws-sdk/client-sqs` 3                  | Repeated queue-attribute reads, missing-queue error, in-flight abort, supplied client survives `kit.close()`, owned client destroyed                 |
| LocalStack 4.12 (community)            | `@aws-sdk/client-dynamodb` 3             | Repeated table lists with describe/scan, missing-table error, in-flight abort, supplied client survives `kit.close()`, owned client destroyed        |

Exact driver patch versions are locked in `pnpm-lock.yaml`. These are configured service
versions, not a claim that every peer dependency version has integration coverage.
Other driver versions and topologies (TLS/authentication failures, replication,
Kafka ACLs and multi-broker failover) remain outside this suite.

The object-storage image is `pgsty/silo:RELEASE.2026-12-07T07-00-00Z`, not official MinIO.
Docker Hub and Quay no longer serve anonymous pulls of `minio/minio`. Silo speaks the S3 API,
accepts `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`, and serves `/minio/health/live`.
The adapter under test is the `minio` client.

The CockroachDB service is `cockroachdb/cockroach:v26.2.14`, started with `start-single-node --insecure`.
v26.2 is the current LTS line (maintenance support to September 2027); v26.4 is newer but is a
regular release until it is promoted. The patch is pinned so a CI run tests the same server as a
local run. Single-node clusters need no license key and are not throttled, and insecure mode
avoids certificates for a disposable loopback-only service. The store is in memory (1 GiB) with a
128 MiB cache and 256 MiB SQL memory, so the node writes no data files. The image's entrypoint creates the
`healthzkit` database and user and writes `init_success` once its grants have run. The health check
waits for that file and then runs `SELECT 1` as `healthzkit` in `healthzkit`, so the service is
healthy only when the test user can query. It is healthy in about 15 seconds. CockroachDB reports an
empty `pg_stat_activity`, so the suite observes the adapter's sessions in
`crdb_internal.cluster_sessions` by `application_name`, ignoring `CLOSED` rows kept by the closed-session
cache. The first probe also reads `version()` through the metadata callback and requires
`CockroachDB CCL v26.2.`, so the suite fails if its URL points at Postgres.

The AWS endpoint is `localstack/localstack:4.12` with only S3, SQS, and DynamoDB enabled and
loaded at startup; the health check waits until all three report `running`. LocalStack
images from 2026.03 on require an auth token; 4.12 is the last community image and starts
without one. The suites call the endpoint through the AWS SDK v3 clients with SigV4 signing,
explicit dummy credentials (AWS's documented example key pair), `us-east-1`, and path-style
S3 addressing, so environment credentials, profiles, and instance metadata are never read.
LocalStack accepts any signature, so the suites cover request building, signing, endpoint
resolution, the HTTP handler, and error parsing, not signature rejection. `aws-sdk` v2 is
retired and not tested here.

These drivers stay mock-tested. Each entry names the version it was checked against and
what would have to change before it joins this suite.

- Azure Service Bus (`@azure/service-bus` 7.10.0) was tried against Microsoft's emulator,
  `mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1` (the same digest as `latest`), with
  its `mcr.microsoft.com/mssql/server:2022-latest` sidecar. The emulator cannot serve the call the
  adapter makes. It answers the management read on port 5300 with a queue description that has no
  `AccessedAt` and no `CountDetails`. `getQueue` and `queueExists` succeed. `getQueueRuntimeProperties`
  requires `AccessedAt`, so every probe of an existing queue fails with `RestError`
  `PARSE_ERROR` (HTTP 200). A missing queue does fail as `MessageEntityNotFoundError`. An in-flight
  abort settles at once and closes the request, but the result carries the SDK's `AbortError` instead
  of the caller's reason. A supplied client stays usable after `kit.close()`. The adapter has no
  `dispose`, and the administration client has no `close()`, so an owned client's keep-alive
  connection was still open 5 s after `kit.close()`. The other cost was also high. The emulator and
  SQL Server images are 313 MB and 2.2 GB. SQL Server used about 890 MB of memory. Both images need
  `ACCEPT_EULA=Y`, and the emulator needs its own `Config.json`. The image is distroless with no shell,
  so Compose `--wait` would need another container to probe its health endpoint. Startup was not the
  blocker: on the slow local Docker host the emulator was ready 48 s after start, and SQL Server was
  ready in 12 s. Revisit when an emulator release returns `AccessedAt` and `CountDetails` for a queue,
  so `getQueueRuntimeProperties` parses. The suite could then cover success, mapped failure, abort, and a
  supplied client. An owned client could join only if the adapter gains a disposal hook.
- `mysql` 2.18.1 (last released January 2020) implements only `mysql_native_password`
  (`lib/protocol/Auth.js`). Against the MySQL 8.4 service it fails with
  `ER_NOT_SUPPORTED_AUTH_MODE`: the user is on `caching_sha2_password`, and 8.4 ships
  `mysql_native_password` disabled. A separate MySQL 8.4 started with
  `--mysql-native-password=ON` and a `mysql_native_password` user does pass the ownership
  cases: repeated probes, SQL error, borrowed connection release, a supplied pool and a supplied
  connection survive `kit.close()`, the owned pool ends, and a refused port leaves no reconnect.
  It is not added. It would mean a second MySQL service that turns a deprecated plugin back on
  for one unmaintained driver. MySQL 9.0 removed both the plugin and the option. Enabling it on
  the existing service would change the server `mysql2` is tested against. Revisit if a `mysql`
  release authenticates with `caching_sha2_password`, which would let it run against the
  existing service. Also revisit if MySQL 8.4 with `mysql_native_password` re-enabled becomes a
  documented target for the adapter.
- `node-rdkafka` 3.6.1 (bundled librdkafka 2.12.0) no longer fails the ownership cases. The
  adapter loads `Producer` in plain Node ESM, bounds an owned connect and metadata request at
  5 s and settles them on the check signal, and `kit.close()` resolves for a producer that never
  connected. Against the Kafka 3.9.1 service, run by hand, owned probes pass, owned close drops the
  broker connection with no reconnect, a refused port fails in about 5 s, and a supplied producer
  survives `kit.close()`. The packed consumer smoke covers the ESM load and refused port on every
  CI run. Joining the existing Kafka service is a follow-up. It needs this job to load a
  node-rdkafka build for its own Node version: the dependency cache key omits the Node version, so
  a binary compiled by another CI leg can be restored here.
- `@valkey/valkey-glide` 2.5.3 loads from its prebuilt binary and reaches Valkey.
  `GlideClient.close()` returns `void`. It does drop the server connection, but about three
  seconds later (5 of 5 runs), with nothing to await. A longer wait could absorb that, so the
  delay alone would not block the suite. Refusal does block it. `GlideClient.createClient`
  against a refused port rejects after `connectionTimeout`, and the client core keeps
  reconnecting after that (12 attempts in 30 s, with backoff capped near 3.2 s). No client object
  is left for `kit.close()` to close. A `lazyConnect` client also keeps reconnecting after
  `close()`. A connected client whose server went away stops after `close()`. The driver is not
  forked to force a disconnect. Revisit when a GLIDE release stops reconnecting after
  `createClient` rejects, or lets that attempt be cancelled.
- Upstash (`@upstash/redis` 1.41.0) is an HTTPS REST API, and a cloud account is not a
  disposable Compose service. The committed tests mock it. `upstash.test.ts` passes a stub
  client, and `upstash-cancellation.test.ts` replaces `@upstash/redis` with `vi.doMock`. The
  replacement models the client's request path: a deferred auto-pipeline, a function-form
  `signal`, and no retry after an abort. When HEALTH-31 landed, the real client was run by hand
  against a local HTTP server. That run showed that a function-form abort rejects with its reason
  and sends nothing when the signal is already aborted, while a plain signal becomes a fake
  `200 Aborted` response. No committed test repeats it. The adapter owns no connection and has
  no `dispose`, so the close cases do not apply. Only a real Upstash database covers TLS, token
  rejection, Upstash's error and rate-limit responses, and its latency. Revisit if Upstash ships a
  local emulator that speaks its REST protocol. A committed local-server test for request
  building and abort would run under `vp test`, not here.

Drizzle, Prisma, SQLite, HTTP, Node, and PaaS adapters are not backed by a Compose service
here. The query builders are covered only through the drivers already listed.

## Time limits and ownership

New suites have 15-second test deadlines; connections/requests/server selection
use one-second driver bounds, Kafka retries are disabled, and MongoDB read/write
retries are disabled. MySQL disables pool queuing and sets a one-second server
SELECT execution limit. Owned MySQL pools put that limit in the health query.
postgres.js uses a one-second connect timeout and a one-second statement timeout.
CockroachDB pools use a one-second `connectionTimeoutMillis` (passed to owned pools through
`pgOption`) and one-second `statement_timeout` and `query_timeout` on owned connections.
node-redis and iovalkey use one-second connect and command limits.
Elasticsearch requests time out at one second and do not retry. Memcached clients
use a one-second operation timeout and do not retry. MinIO retries are disabled.
AWS SDK clients make one attempt with one-second connect and request timeouts
(`throwOnRequestTimeout`); abort tests use a five-second request timeout so only the abort
can close the held request inside its 500 ms bound.
RabbitMQ manager startup has a two-second ceiling. Owned managers use a one-second
reconnect interval so a missed `kit.close()` is visible. CI also bounds Compose
startup to 180 seconds and the whole job to 15 minutes. Test/process deadlines are
fallback ceilings, not cancellation APIs for driver operations.

Checked-out Postgres, CockroachDB, and MySQL connections, AMQP channels, and KafkaJS admins are
released after a successful probe and after a failed probe. Supplied clients, pools,
connections, and BullMQ queues stay open and usable after `kit.close()`. The caller
closes them in `finally`. Adapter-owned clients and pools close on `kit.close()`,
and a second close is the same shutdown. Owned ioredis, node-redis, postgres.js,
MongoDB, Mongoose, RabbitMQ, Elasticsearch, Memcached, memjs, MinIO, and iovalkey
connections stay usable across a failed probe and are gone after close.
`kit.close()` destroys the HTTP agent created for an owned MinIO client. A supplied
MinIO client, and an agent passed as `transportAgent`, stay open.
AWS SDK suites route each client through a local TCP proxy that counts the connections the
service sees. A supplied S3, SQS, or DynamoDB client answers after `kit.close()` over the
same keep-alive connection, with no new connection; an owned client's connections close.
For abort, the proxy forwards the request to LocalStack and holds the response; aborting
the check's signal must resolve it with the caller's reason within 500 ms and close that
connection, and the same client then probes successfully.
Refused ports are temporarily reserved on loopback and released before probing
(a small OS port-reuse race is possible). A refused connection does not leave an
adapter-created client reconnecting. amqplib URL mode does not keep a connection
when the handshake fails. BullMQ does not create a client.

MongoDB and Kafka operation failures run real server commands inside metadata
callbacks. They test error translation, release, and subsequent client usability.
RabbitMQ tests create an exclusive auto-deleted queue, Kafka requests an invalid
empty topic, and database queries do not write application data. AWS suites create a
randomly named bucket with one object, an SQS queue, and a DynamoDB table, and leave them for
Compose teardown. SQS tests never send, receive, or delete messages; the supplied-client test
asserts the adapter issued only `GetQueueAttributes`. Do not point the suites at production.

CI captures Compose logs on failure and tears down with `if: always()`, including
after startup/test failures. For local diagnosis use
`docker compose -f tools/integration/compose.yml logs --no-color` before teardown.

The BullMQ suite uses `HEALTHZKIT_REDIS_URL` (host and port only; local disposable Redis without authentication or TLS). It seeds jobs for the backlog test, but starts no workers and skips queue metadata updates. It verifies queue access, not worker health or backlog processing. Unit tests cover the BullMQ 5 count contract and backlog threshold boundaries.
