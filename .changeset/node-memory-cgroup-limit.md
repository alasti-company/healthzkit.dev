---
"@healthzkit/node": minor
---

Add an opt-in `useCgroupLimit` option to `memoryAdapter` to compare `rss` or `heapUsed` against the container's current cgroup v2 (`memory.max`) or cgroup v1 (`memory.limit_in_bytes`) memory limit. Explicit `maxBytes` still takes precedence, and opting in without `maxBytes` fails closed when no cgroup limit is set or cannot be read.
