# @healthzkit/bullmq

## 0.3.0

### Minor Changes

- cf7fcf7: Support BullMQ 6.3.5 and later v6 releases alongside BullMQ 5. Set `bullmqVersion: 6` for a BullMQ 6 Queue: paused jobs count toward `waiting`, and the `paused` count is always zero. BullMQ 5 behavior is unchanged.

## 0.2.1

### Patch Changes

- Updated dependencies [38f567b]
  - @healthzkit/shared@0.2.0

## 0.2.0

### Minor Changes

- ef1b6ff: Add a BullMQ 5 adapter for application-owned Queues with bounded count queries and optional per-state backlog thresholds. Preserve Queue ownership and report queue access separately from worker health.
