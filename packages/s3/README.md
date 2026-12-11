# @healthzkit/s3

Amazon S3 **healthzkit** `HealthAdapter` for AWS SDK v3 **[`@aws-sdk/client-s3`](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/s3/)**. Successful checks call `ListBuckets` and return `ok` with `metadata.latencyMs` and `metadata.bucketCount`. Failed checks return `fail` with the caught error.

## Install

```bash
npm install @healthzkit/s3 healthzkit @aws-sdk/client-s3
```

## Package entrypoints

| Import              | Exports                                             |
| ------------------- | --------------------------------------------------- |
| `@healthzkit/s3`    | Both factories and their option types listed below  |
| `@healthzkit/s3/v3` | `s3V3Adapter` and `S3V3AdapterOptions`              |
| `@healthzkit/s3/v2` | `s3V2Adapter` and `S3V2AdapterOptions` (deprecated) |

## Shared options

Both factories accept `BaseS3Options`:

| Option     | Description                                                                                                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `metadata` | Optional `(client) => Record<string, unknown>` (sync or async) that adds result metadata. The adapter's `latencyMs` and `bucketCount` take precedence over matching hook fields. |

Pass either `config` or an existing `client`. Use the client or configuration for your SDK version.

## `s3V3Adapter` (`@aws-sdk/client-s3`)

**Peer:** `@aws-sdk/client-s3` ≥ 3.

Uses `S3Client` and `ListBucketsCommand`. Use this adapter for new code.

### Config

The adapter lazily imports `@aws-sdk/client-s3`, constructs `new S3Client(config)` once, and reuses it across checks.

```ts
import { createHealthKit } from "healthzkit";
import { s3V3Adapter } from "@healthzkit/s3/v3";

const kit = createHealthKit({
  checks: [
    {
      name: "s3",
      type: ["readiness"],
      adapter: s3V3Adapter({
        config: { region: process.env.AWS_REGION ?? "us-east-1" },
      }),
    },
  ],
});
```

### Existing client

```ts
import { S3Client } from "@aws-sdk/client-s3";
import { s3V3Adapter } from "@healthzkit/s3";

const client = new S3Client({ region: "us-east-1" });

const adapter = s3V3Adapter({
  client,
  metadata: async () => ({ sdk: "v3" }),
});
```

## AWS SDK v2 (deprecated)

`s3V2Adapter` and its option types, including `S3V2AdapterOptions`, are deprecated and will be removed in a future major release. Existing integrations can still use `aws-sdk` v2. To migrate, use `s3V3Adapter` with `S3V3AdapterOptions`. Pass AWS SDK v3 configuration or supply an existing `S3Client`.

The v2 examples require the optional `aws-sdk` peer. To add it to an existing integration, run the following command.

```bash
npm install aws-sdk@2
```

Uses the v2 `S3` client and `listBuckets()`.

### Config

The adapter loads `aws-sdk` and creates a client with `new AWS.S3(config)` on demand. Later checks reuse the cached client.

```ts
import { createHealthKit } from "healthzkit";
import { s3V2Adapter } from "@healthzkit/s3";

const kit = createHealthKit({
  checks: [
    {
      name: "s3",
      type: ["readiness"],
      adapter: s3V2Adapter({
        config: { region: process.env.AWS_REGION ?? "us-east-1" },
      }),
    },
  ],
});
```

### Existing client

```ts
import AWS from "aws-sdk";
import { s3V2Adapter } from "@healthzkit/s3/v2";

const client = new AWS.S3({ region: "us-east-1" });

const adapter = s3V2Adapter({
  client,
  metadata: () => ({ sdk: "v2" }),
});
```

## Check result

On success:

```json
{
  "status": "ok",
  "metadata": { "latencyMs": 42, "bucketCount": 3 }
}
```

On failure, `status` is `"fail"` and `error` is set (see [healthzkit](https://github.com/alasti-company/healthzkit) for how that rolls up into probe responses).

## Scheduling

For S3 buckets that should not be queried on every check, pair these adapters with a **`schedule`** on the check so readiness reads cached results. See the **Scheduling** section in the `healthzkit` README.

## Development

From the monorepo root:

```bash
vp install
vp test --filter @healthzkit/s3
vp pack --filter @healthzkit/s3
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
