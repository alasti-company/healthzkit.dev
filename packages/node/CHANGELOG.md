# @healthzkit/node

## 0.3.0

### Minor Changes

- d3dd128: Add an opt-in inode floor to `diskAdapter`: `minAvailableInodes` (positive safe integer) and `minAvailableInodePercent` (greater than 0 through 100), both inclusive and validated like `minAvailableBytes` and `minAvailablePercent`. The check reads `ffree` and `files` from the same `statfs` call, fails when an inode threshold is missed or the filesystem reports zero or invalid inode counts, and adds `availableInodes`, `totalInodes`, and `availableInodePercent` to metadata. Checks that set only byte thresholds behave as before. An inode threshold alone is now a valid configuration. Values are the filesystem's reported free inodes; inode quotas and overlay mounts can disagree. No file is written.
- 20d69b0: Add an opt-in `failAfterConsecutive` count to `memoryAdapter`, `eventLoopAdapter`, and `diskAdapter`. It is a positive safe integer, validated like the other counts. When set, the check returns `ok` for the first N-1 consecutive bad observations, fails on the Nth, and returns `ok` on the next good observation, which resets the count. Memory and disk count each `check()` call on the adapter instance; the event loop counts completed windows. Read errors, cancellation, and event-loop warm-up still fail at once and do not change the count. The option appears in metadata only when set. Omit it and one bad observation fails the check, as before.

### Patch Changes

- Updated dependencies [38f567b]
  - @healthzkit/shared@0.2.0

## 0.2.0

### Minor Changes

- 92f2c2a: Add an opt-in `useCgroupLimit` option to `memoryAdapter` to compare `rss` or `heapUsed` against the container's current cgroup v2 (`memory.max`) or cgroup v1 (`memory.limit_in_bytes`) memory limit. Explicit `maxBytes` still takes precedence, and opting in without `maxBytes` fails closed when no cgroup limit is set or cannot be read.

## 0.1.0

### Minor Changes

- 40ff5ce: Add optional Node.js memory, event-loop delay, and disk-capacity readiness adapters with explicit thresholds and disposable background monitoring.
