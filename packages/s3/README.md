# @healthzkit/s3

Amazon S3 **healthzkit** `HealthAdapter` for AWS SDK v3 **[`@aws-sdk/client-s3`](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/s3/)**. Successful checks call `ListBuckets` and return `ok` with `metadata.latencyMs`, `metadata.bucketCount`, plus any fields from an optional `metadata` hook; failures return `fail` with the caught error.

## Install

```bash
npm install @healthzkit/s3 healthzkit @aws-sdk/client-s3
```

`@aws-sdk/client-s3` ≥ 3 is an optional peer. Install it when you use this adapter.

## Package entrypoints

| Import              | Exports                                |
| ------------------- | -------------------------------------- |
| `@healthzkit/s3`    | `s3V3Adapter` and `S3V3AdapterOptions` |
| `@healthzkit/s3/v3` | `s3V3Adapter` and `S3V3AdapterOptions` |

## Options

| Option     | Description                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| `metadata` | Optional `(client, signal) => Record<string, unknown>` (sync or async) merged into metadata with `latencyMs`. |

Pass either `config` or an existing `client` (not both).

## `s3V3Adapter` (`@aws-sdk/client-s3`)

**Peer:** `@aws-sdk/client-s3` ≥ 3.

Uses `S3Client` and `ListBucketsCommand`.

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

For S3 buckets that should not be queried on every check, pair this adapter with a **`schedule`** on the check so readiness reads cached results. See the **Scheduling** section in the `healthzkit` README.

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
AWS SDK v3 receives it as `send(command, { abortSignal })`. Cancellation does not
destroy the client, so you can keep sharing it with your application. For additional
bounds, configure `requestHandler` connection/request (or socket) timeouts and `maxAttempts`.

Calling `check()` without context still works. Cancellation is cooperative: a
custom transport or metadata hook can keep work pending. Healthzkit retains
in-flight deduplication until that work settles; it does not start overlapping
retries to recover from a timeout. Metadata hooks receive the client, not the
context signal, so give any additional operations their own driver timeouts.

See [cancellation and driver timeout guidance](https://healthzkit.dev/guide/checks-and-adapters#driver-timeouts)
and [scheduling](https://healthzkit.dev/guide/scheduling).

## Resource ownership

When you pass `config`, disposal calls `destroy()` on the constructed client, including its request handler and any agents owned by that handler. Passing `config.requestHandler` (including handler options with custom agents) transfers their shutdown lifecycle to that client. To retain ownership of a shared handler or agent, construct the AWS client yourself and pass `client`; the adapter never destroys supplied clients.
