# @healthzkit/node

Optional Node.js-only memory, event-loop delay, and disk-capacity checks for healthzkit. Requires Node.js 22.12+ and ESM. Uses built-in APIs; no driver peers or native dependencies.

```sh
npm install healthzkit @healthzkit/node
```

```ts
import { createHealthKit } from "healthzkit";
import { memoryAdapter, eventLoopAdapter, diskAdapter } from "@healthzkit/node";

const kit = createHealthKit({
  output: { exposeError: false, exposeMetadata: false },
  checks: [
    {
      name: "memory",
      type: ["readiness"],
      adapter: memoryAdapter({ metric: "rss", maxBytes: 512 * 1024 * 1024 }),
    },
    {
      name: "event-loop",
      type: ["readiness"],
      adapter: eventLoopAdapter({ maxDelayMs: 100, resolutionMs: 10, windowMs: 1000 }),
    },
    {
      name: "disk",
      type: ["readiness"],
      adapter: diskAdapter({
        path: ".",
        minAvailableBytes: 1024 * 1024 * 1024,
        minAvailablePercent: 10,
      }),
      schedule: { intervalMs: 10_000 },
    },
  ],
});

// Wire await kit.handleReadiness() into your HTTP handler.
kit.start();
// After draining application traffic, during shutdown:
await kit.close();
```

These budgets are illustrative. Measure representative load and choose headroom for your workload. A `fail` returns readiness HTTP 503 by default. By default there is no hysteresis: one bad observation fails the check and recovery follows the next passing observation. Tight thresholds can flap, and removing overloaded replicas can increase load on the others. To require consecutive bad observations before failing, opt in with `failAfterConsecutive` (see [Consecutive failures](#consecutive-failures)). Consider alerts or `onFail.treatAs: "degraded"` for advisory checks (degraded defaults to HTTP 200). Keep resource and dependency failures out of liveness unless restarting is proven to fix the cause; otherwise you can create restart loops. A blocked event loop cannot serve health requests promptly, even with a background monitor.

## Consecutive failures

All three adapters accept an opt-in `failAfterConsecutive` count. Omit it and one bad observation fails the check, exactly as before.

```ts
import { memoryAdapter, eventLoopAdapter, diskAdapter } from "@healthzkit/node";

memoryAdapter({ useCgroupLimit: true, failAfterConsecutive: 3 });
eventLoopAdapter({ maxDelayMs: 100, windowMs: 1000, failAfterConsecutive: 3 });
diskAdapter({ path: ".", minAvailablePercent: 10, failAfterConsecutive: 2 });
```

- **Why:** a `fail` returns readiness HTTP 503 by default. One noisy reading near a tight threshold, such as a garbage-collection spike or a single slow window, can flap readiness: the replica leaves the load balancer, its traffic moves to the other replicas, and they can cross the same threshold. Requiring consecutive bad observations absorbs a short spike.
- **Semantics:** `failAfterConsecutive` must be a positive safe integer; `1` is the default behavior. The check returns `ok` for the first N-1 consecutive bad observations, fails on the Nth, stays failed while observations stay bad, and returns `ok` on the next good observation, which resets the count.
- **Cost:** the option delays a real failure. A sustained breach reports `ok` until the Nth bad observation, while metadata still shows the over-budget reading. Pick the smallest count that covers spikes you have measured.
- **What counts:** for memory and disk, each `check()` call on that adapter instance is one observation, so the delay depends on how often it runs. Without a schedule, each request that runs the check counts; concurrent requests share one in-flight run and count once. With [Scheduling](https://healthzkit.dev/guide/scheduling) (`schedule: { intervalMs }`), the delay is about N × `intervalMs`. For the event loop, each completed window is one observation regardless of how often checks run, so a fail appears after about N × `windowMs`, and an empty window counts as bad.
- **What does not count:** errors still fail at once and leave the count unchanged. That covers an unset or unreadable cgroup limit, an unreadable memory reading, an inaccessible path, invalid filesystem statistics, cancellation, and event-loop warm-up.
- **State:** the count belongs to the adapter instance. Checks or kits that share one adapter share its count; create a separate adapter for each independent count.
- **Stacking:** platform probe settings, such as Kubernetes `failureThreshold` × `periodSeconds`, add their own delay on top of this one.
- Metadata includes `failAfterConsecutive` when you set it.

## Memory

`memoryAdapter({ maxBytes, metric?, failAfterConsecutive? })` or `memoryAdapter({ useCgroupLimit: true, maxBytes?, metric?, failAfterConsecutive? })`, also exported from `@healthzkit/node/memory`.

- Specify `maxBytes` (a finite positive safe integer; equality passes), set `useCgroupLimit: true`, or pass both.
- An explicit `maxBytes` always wins. When both `maxBytes` and `useCgroupLimit: true` are provided, `memoryAdapter` uses `maxBytes` and does not read cgroup files.
- With `useCgroupLimit: true` and no `maxBytes`, each check reads the container's current Linux cgroup memory limit and uses it as `maxBytes`:
  - **cgroup v2:** reads `memory.max` along the process's cgroup hierarchy from `/proc/self/cgroup` under `/sys/fs/cgroup` and takes the tightest finite limit. A value of `max` means no limit.
  - **cgroup v1:** reads `memory.limit_in_bytes` under `/sys/fs/cgroup/memory` (and `hierarchical_memory_limit` from `memory.stat` when present). Unbounded kernel sentinels above `Number.MAX_SAFE_INTEGER` (for example `9223372036854771712`) mean no limit.
  - **No limit or unreadable cgroup:** when `useCgroupLimit: true` is set without `maxBytes`, the check fails closed. It never falls back to a host-memory percentage or `os.totalmem()`.
- `metric` defaults to `rss`: whole-process resident bytes, including native allocations. In worker threads, RSS covers the whole process.
- `heapUsed` measures the current isolate's V8 heap, not all process memory or total container consumption. Garbage collection makes it fluctuate. Neither metric measures total container memory (such as page cache or sibling processes in the same cgroup).
- Metadata: `metric`, `usedBytes`, `maxBytes`, plus `failAfterConsecutive` when set and `cgroupVersion` (`"v1"` or `"v2"`) when the limit comes from cgroups. Readings are instantaneous; RSS can remain high due to allocator fragmentation. Use [Scheduling](https://healthzkit.dev/guide/scheduling) if you want to cache cgroup file reads across requests.

```ts
// Inside a Kubernetes pod or container with a memory limit:
memoryAdapter({ useCgroupLimit: true });

// Explicit override when configured, otherwise fall back to the cgroup limit:
memoryAdapter({ maxBytes: configuredMaxBytes, useCgroupLimit: true });
```

## Event-loop delay

`eventLoopAdapter({ maxDelayMs, resolutionMs?, windowMs?, failAfterConsecutive? })`, also exported from `@healthzkit/node/event-loop`.

- `maxDelayMs` is required, finite and positive. Equality passes. Delay is the maximum **sampled timer delay** in the last completed window, converted from Node's nanoseconds to milliseconds. It includes the sampling resolution baseline: `maxDelayMs` must be greater than `resolutionMs`.
- `resolutionMs` defaults to 10; `windowMs` defaults to 1000. Both must be positive integers no greater than 2,147,483,647; the window must be at least twice the resolution.
- Monitoring starts at factory construction. Before the first completed window, checks immediately return `fail` with `warmingUp: true`; there is no per-check sleep. Empty windows also fail, without a `delayMs` value.
- An unreferenced interval snapshots and resets the histogram in fixed windows. Repeated checks return copies of the latest completed window. A window callback can run late under load; `observedWindowMs` reports its actual elapsed duration. Sampling is approximate, not a bound on every request or a guarantee to detect every stall. A bad window remains visible until the next window completes. This measures the calling thread's event loop.
- Metadata: `warmingUp`, `sampleCount`, `delayMs` (when sampled), `maxDelayMs`, `resolutionMs`, `windowMs`, `failAfterConsecutive` (when set), `observedWindowMs` (after warm-up).
- Call `await kit.close()` or `await adapter.dispose()` to disable the owned histogram and clear its timer. Disposal is terminal and idempotent. Create a separate adapter for each kit that closes independently; closing one kit disposes a shared adapter for every kit using it. Neither monitor nor interval keeps the process alive. `kit.stop()` only stops core scheduling; it does not dispose the monitor.

## Disk capacity

`diskAdapter({ path, minAvailableBytes?, minAvailablePercent?, minAvailableInodes?, minAvailableInodePercent?, failAfterConsecutive? })`, also exported from `@healthzkit/node/disk`.

- `path` must name an existing file or directory on the target filesystem. Relative paths resolve against the working directory at check time. At least one threshold is required; every threshold you provide must pass. `failAfterConsecutive` is not a threshold.
- `minAvailableBytes`: positive safe integer, inclusive lower bound. `minAvailablePercent`: finite number greater than 0 through 100, inclusive lower bound.
- `minAvailableInodes` and `minAvailableInodePercent` are an opt-in inode floor with the same rules: a positive safe integer count and a percentage greater than 0 through 100, both inclusive lower bounds. Omit both and the check uses blocks only, as before.
- Uses `fs.promises.statfs` with BigInt: available bytes = `bavail * bsize` (blocks available to unprivileged users); total bytes = `blocks * bsize`; available percent = `bavail / blocks * 100`. Metadata byte counts are exact **decimal strings**, percentages are floating point.
- With an inode threshold, free inodes = `ffree` and total inodes = `files` from the same `statfs` call; available inode percent = `ffree / files * 100`. These are the free inodes the filesystem reports, not a per-user allowance: inode quotas, overlay and union mounts, and filesystems that allocate inodes dynamically (such as btrfs, which can report zero total inodes) can disagree with what a write actually gets. Zero or invalid inode counts fail the check when an inode threshold is set and are ignored otherwise.
- Metadata: `availableBytes`, `totalBytes`, `availablePercent`, configured thresholds, and `failAfterConsecutive` when set. With an inode threshold, also `availableInodes` and `totalInodes` (decimal strings) and `availableInodePercent`. Paths and raw filesystem errors are omitted. Unknown/zero total capacity, invalid statistics, inaccessible paths, and unsupported filesystem/platform operations fail safely.
- This measures filesystem capacity as reported by the OS. It does not prove writability, measure inode exhaustion unless you set an inode threshold, guarantee quotas, or reserve space. No file is created to test writability, because a test write could fill the volume the check protects. Containers, overlays, network filesystems and quotas can report capacity different from an application's effective allowance. Check the actual mounted data volume and verify behavior on your deployment platform.
- `statfs` is not cancellable; a core timeout does not stop pending filesystem I/O. No files are opened or written and no resources need disposal.

See [Scheduling](https://healthzkit.dev/guide/scheduling) to cache filesystem reads. Public metadata can reveal resource budgets, so use output filtering.

Node API references: [process memory](https://nodejs.org/api/process.html#processmemoryusage), [event-loop monitoring](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions), [filesystem statistics](https://nodejs.org/api/fs.html#fspromisesstatfspath-options).
