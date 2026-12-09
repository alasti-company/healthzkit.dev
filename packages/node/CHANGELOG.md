# @healthzkit/node

## 0.2.0

### Minor Changes

- 92f2c2a: Add an opt-in `useCgroupLimit` option to `memoryAdapter` to compare `rss` or `heapUsed` against the container's current cgroup v2 (`memory.max`) or cgroup v1 (`memory.limit_in_bytes`) memory limit. Explicit `maxBytes` still takes precedence, and opting in without `maxBytes` fails closed when no cgroup limit is set or cannot be read.

## 0.1.0

### Minor Changes

- 40ff5ce: Add optional Node.js memory, event-loop delay, and disk-capacity readiness adapters with explicit thresholds and disposable background monitoring.
