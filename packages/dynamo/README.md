# @healthzkit/dynamo

Amazon DynamoDB **healthzkit** `HealthAdapter` for AWS SDK v3 **[`@aws-sdk/client-dynamodb`](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/dynamodb/)**. Successful checks call `ListTables` with `Limit: 1` and return `ok` with `metadata.latencyMs`. Failed checks return `fail` with the caught error.

## Install

```bash
npm install @healthzkit/dynamo healthzkit @aws-sdk/client-dynamodb
```

## Package entrypoints

| Import                  | Exports                                                     |
| ----------------------- | ----------------------------------------------------------- |
| `@healthzkit/dynamo`    | Both factories and their option types listed below          |
| `@healthzkit/dynamo/v3` | `dynamoV3Adapter` and `DynamoV3AdapterOptions`              |
| `@healthzkit/dynamo/v2` | `dynamoV2Adapter` and `DynamoV2AdapterOptions` (deprecated) |

## Shared options

Both factories accept `BaseDynamoOptions`:

| Option     | Description                                                                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `metadata` | Optional `(client) => Record<string, unknown>` (sync or async) that adds result metadata. The adapter's `latencyMs` takes precedence over matching hook fields. |

Pass either `config` or an existing `client`. Use the client or configuration for your SDK version.

## `dynamoV3Adapter` (`@aws-sdk/client-dynamodb`)

**Peer:** `@aws-sdk/client-dynamodb` ≥ 3.

Uses `DynamoDBClient` and `ListTablesCommand` with `Limit: 1`. Use this adapter for new code.

### Config

The adapter lazily imports `@aws-sdk/client-dynamodb`, constructs `new DynamoDBClient(config)` once, and reuses it across checks.

```ts
import { createHealthKit } from "healthzkit";
import { dynamoV3Adapter } from "@healthzkit/dynamo/v3";

const kit = createHealthKit({
  checks: [
    {
      name: "dynamodb",
      type: ["readiness"],
      adapter: dynamoV3Adapter({
        config: { region: process.env.AWS_REGION ?? "us-east-1" },
      }),
    },
  ],
});
```

### Existing client

```ts
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { dynamoV3Adapter } from "@healthzkit/dynamo";

const client = new DynamoDBClient({ region: "us-east-1" });

const adapter = dynamoV3Adapter({
  client,
  metadata: async () => ({ sdk: "v3" }),
});
```

## AWS SDK v2 (deprecated)

`dynamoV2Adapter` and its option types, including `DynamoV2AdapterOptions`, are deprecated and will be removed in a future major release. Existing integrations can still use `aws-sdk` v2. To migrate, use `dynamoV3Adapter` with `DynamoV3AdapterOptions`. Pass AWS SDK v3 configuration or supply an existing `DynamoDBClient`.

The v2 examples require the optional `aws-sdk` peer. To add it to an existing integration, run the following command.

```bash
npm install aws-sdk@2
```

Uses the v2 `DynamoDB` client and `listTables({ Limit: 1 })`.

### Config

The adapter loads `aws-sdk` and creates a client with `new AWS.DynamoDB(config)` on demand. Later checks reuse the cached client.

```ts
import { createHealthKit } from "healthzkit";
import { dynamoV2Adapter } from "@healthzkit/dynamo";

const kit = createHealthKit({
  checks: [
    {
      name: "dynamodb",
      type: ["readiness"],
      adapter: dynamoV2Adapter({
        config: { region: process.env.AWS_REGION ?? "us-east-1" },
      }),
    },
  ],
});
```

### Existing client

```ts
import AWS from "aws-sdk";
import { dynamoV2Adapter } from "@healthzkit/dynamo/v2";

const client = new AWS.DynamoDB({ region: "us-east-1" });

const adapter = dynamoV2Adapter({
  client,
  metadata: () => ({ sdk: "v2" }),
});
```

## Check result

On success:

```json
{
  "status": "ok",
  "metadata": { "latencyMs": 42 }
}
```

On failure, `status` is `"fail"` and `error` is set (see [healthzkit](https://github.com/alasti-company/healthzkit) for how that rolls up into probe responses).

## Scheduling

For DynamoDB tables that should not be queried on every check, pair these adapters with a **`schedule`** on the check so readiness reads cached results. See the **Scheduling** section in the `healthzkit` README.

## Development

From the monorepo root:

```bash
vp install
vp test --filter @healthzkit/dynamo
vp pack --filter @healthzkit/dynamo
```

See the repo root `AGENTS.md` for Vite+ / `vp` conventions.

## Cancellation and timeouts

The adapter consumes `CheckContext.signal` when Healthzkit reaches a check deadline.
AWS SDK v3 receives it as `send(command, { abortSignal })`. AWS SDK v2 aborts
only the returned request and removes the abort listener when that request settles.
Neither path destroys the client, so you can keep sharing it with your application.
For additional bounds, configure SDK v3's `requestHandler` connection/request
(or socket) timeouts and `maxAttempts`, or SDK v2's `httpOptions.connectTimeout`,
`httpOptions.timeout`, and `maxRetries`.

Calling `check()` without context still works. Cancellation is cooperative: a
custom transport or metadata hook can keep work pending. Healthzkit retains
in-flight deduplication until that work settles; it does not start overlapping
retries to recover from a timeout. Metadata hooks receive the client, not the
context signal, so give any additional operations their own driver timeouts.

See [cancellation and driver timeout guidance](https://healthzkit.dev/guide/checks-and-adapters#driver-timeouts)
and [scheduling](https://healthzkit.dev/guide/scheduling).

## Resource ownership

When you pass `config` to an AWS SDK v3 adapter, disposal calls `destroy()` on the constructed client, including its request handler and any agents owned by that handler. Passing `config.requestHandler` (including handler options with custom agents) transfers their shutdown lifecycle to that client. To retain ownership of a shared handler or agent, construct the AWS client yourself and pass `client`; the adapter never destroys supplied clients.
