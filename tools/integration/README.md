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
export HEALTHZKIT_REDIS_URL=redis://127.0.0.1:56379
export HEALTHZKIT_RABBITMQ_URL=amqp://healthzkit:healthzkit@127.0.0.1:55672
export HEALTHZKIT_KAFKA_URL=127.0.0.1:59092
export HEALTHZKIT_MYSQL_URL=mysql://healthzkit:healthzkit@127.0.0.1:53306/healthzkit
export HEALTHZKIT_MONGO_URL=mongodb://127.0.0.1:57017/healthzkit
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
| Redis 7 Alpine                         | `ioredis` 5                              | Repeated probes, command error, supplied connection survives `kit.close()`, owned connection disconnects, refused connection stops reconnecting      |
| Redis 7 Alpine                         | BullMQ 5                                 | Repeated empty-queue count reads, supplied Queue survives `kit.close()`, closed Queue, refused connection; no adapter-owned client and no probe jobs |
| RabbitMQ 4.1 Alpine                    | `amqplib` 2, `amqp-connection-manager` 5 | Channel release, supplied connection survives `kit.close()`, owned connection closes, refused handshake, owned manager reconnect stops               |
| Apache Kafka 3.9.1 (single-node KRaft) | `kafkajs` 2                              | Repeated cluster probes, temporary admin release, invalid-topic broker error, supplied client survives `kit.close()`, refused connection             |
| MySQL 8.4                              | `mysql2` 3 promise pool                  | Repeated probes, borrowed connection release, SQL error, supplied pool survives `kit.close()`, owned pool closes, refused connection                 |
| MongoDB 8.0                            | `mongodb` 7, Mongoose 9                  | Repeated pings, borrowed connection release, server command error, supplied client survives `kit.close()`, owned client closes, refused connection   |

Exact driver patch versions are locked in `pnpm-lock.yaml`. These are configured service
versions, not a claim that every peer dependency version has integration coverage.
Other driver versions and topologies (TLS/authentication failures, replication,
Kafka ACLs and multi-broker failover) remain outside this suite. `mysql` 2 and
`node-rdkafka` 3 remain mock-tested; mysql 2 does not support MySQL 8.4's default
authentication. Other existing adapter gaps include `postgres`, `redis`, `upstash`,
and the service packages not listed here.

## Time limits and ownership

New suites have 15-second test deadlines; connections/requests/server selection
use one-second driver bounds, Kafka retries are disabled, and MongoDB read/write
retries are disabled. MySQL disables pool queuing and sets a one-second server
SELECT execution limit. Owned MySQL pools put that limit in the health query.
RabbitMQ manager startup has a two-second ceiling. Owned managers use a one-second
reconnect interval so a missed `kit.close()` is visible. CI also bounds Compose
startup to 180 seconds and the whole job to 15 minutes. Test/process deadlines are
fallback ceilings, not cancellation APIs for driver operations.

Checked-out Postgres and MySQL connections, AMQP channels, and KafkaJS admins are
released after a successful probe and after a failed probe. Supplied clients, pools,
connections, and BullMQ queues stay open and usable after `kit.close()`. The caller
closes them in `finally`. Adapter-owned clients and pools close on `kit.close()`,
and a second close is the same shutdown. Owned ioredis, MongoDB, Mongoose, and
RabbitMQ connections stay usable across a failed probe and are gone after close.
Refused ports are temporarily reserved on loopback and released before probing
(a small OS port-reuse race is possible). A refused connection does not leave an
adapter-created client reconnecting. amqplib URL mode does not keep a connection
when the handshake fails. BullMQ does not create a client.

MongoDB and Kafka operation failures run real server commands inside metadata
callbacks. They test error translation, release, and subsequent client usability.
RabbitMQ tests create an exclusive auto-deleted queue, Kafka requests an invalid
empty topic, and database queries do not write application data. Do not point the
suites at production.

CI captures Compose logs on failure and tears down with `if: always()`, including
after startup/test failures. For local diagnosis use
`docker compose -f tools/integration/compose.yml logs --no-color` before teardown.

The BullMQ suite uses `HEALTHZKIT_REDIS_URL` (host and port only; local disposable Redis without authentication or TLS). It creates no jobs or workers and skips queue metadata updates. It verifies queue access, not worker health or backlog processing. Backlog threshold boundaries are covered by unit tests.
